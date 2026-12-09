'use strict'

const { URL } = require('url')

const RANGE_LENGTH = 1

const got = require('@kikobeats/got').extend({
  decompress: false,
  responseType: 'buffer',
  retry: 1,
  headers: {
    Range: `bytes=0-${RANGE_LENGTH - 1}`
  },
  hooks: {
    beforeRetry: [
      options => {
        delete options.headers.range
      }
    ]
  }
})

// `headers` is a prototype getter on IncomingMessage, so spreading never carries it.
const toResponse = response => ({
  statusMessage: 'Not Found',
  statusCode: 404,
  ...response,
  headers: { ...response?.headers }
})

const CACHE_ERROR = `The \`cache\` option needs @kikobeats/cacheable-request.

@kikobeats/got resolved the unpatched cacheable-request@7, which never settles
when the origin keeps the connection alive, and no timeout recovers from it.
Upgrade @kikobeats/got to 11.8.9 or later, which depends on the patched fork.`

const loadCacheableRequestManifest = () =>
  require(require.resolve('cacheable-request/package.json', {
    paths: [require.resolve('@kikobeats/got')]
  }))

// The override is an alias, which keeps the real package name, so the manifest says
// which one got resolved. Only a positive match rejects: the lookup can legitimately
// fail under a bundler, and refusing to run then is worse than missing the warning.
const assertCacheSupport = (load = loadCacheableRequestManifest) => {
  let name
  try {
    name = load().name
  } catch {}
  if (name === 'cacheable-request') throw new TypeError(CACHE_ERROR)
}

const honoredRange = res =>
  res.statusCode === 206 && Number(res.headers['content-length']) <= RANGE_LENGTH

const willRetry = res => {
  const { retry, method } = res.request.options
  return (
    res.retryCount < retry.limit &&
    retry.methods.includes(method) &&
    retry.statusCodes.includes(res.statusCode) &&
    // got declines a 413 outright unless it carries a `retry-after`.
    (res.statusCode !== 413 || res.headers['retry-after'] !== undefined)
  )
}

// got derives `maxRetryAfter` once, when options are normalized: the lesser of the
// numeric `request` and `connect` timeouts, or Infinity when both are absent.
// `extend` above did that without a timeout and froze Infinity, so a 503 with
// `retry-after: 3600` slept an hour. Derive the same cap on each call, and use 0
// when neither timeout is set so a missing timeout does not wait.
// got's `is.number` rejects `NaN`. Keeping it makes `Math.min` return `NaN`, and
// `retryAfter > NaN` never caps the wait, so a NaN connect beside a real request
// timeout sleeps out `retry-after`. The same value must not reach got either:
// `setTimeout(NaN)` runs in 1ms and can spend the only retry before `retry-after`.
const numericTimeout = limit => typeof limit === 'number' && !Number.isNaN(limit)

const timeoutWithoutNaN = timeout => {
  if (typeof timeout !== 'object' || timeout === null) return timeout
  const entries = Object.entries(timeout).filter(([, value]) => !Number.isNaN(value))
  return entries.length === Object.keys(timeout).length ? timeout : Object.fromEntries(entries)
}

const retryAfterLimit = timeout => {
  const limits = (
    typeof timeout === 'number' ? [timeout] : [timeout?.request, timeout?.connect]
  ).filter(numericTimeout)
  return limits.length === 0 ? 0 : Math.min(...limits)
}

const withRetryAfterCap = opts => {
  const timeout = timeoutWithoutNaN(opts.timeout)
  const base = timeout === opts.timeout ? opts : { ...opts, timeout }
  const retry = typeof base.retry === 'number' ? { limit: base.retry } : { ...base.retry }
  if (retry.maxRetryAfter !== undefined) return base
  return { ...base, retry: { ...retry, maxRetryAfter: retryAfterLimit(timeout) } }
}

// `responseType: 'buffer'` would read the whole entity a server sent despite
// `Range`; the status and headers already answer reachability. A cache entry is
// written on `end`, and `maxBody: Infinity` asked for the entity, so both keep
// the body. A retryable status still has to become a retryable error: canceling
// the promise would skip the retry, so the unread body is destroyed instead
// and got sees ECONNRESET.
const shouldAbortDownload = (res, maxBody) =>
  maxBody !== Infinity && !res.request.options.cache && !honoredRange(res)

// Asking for a range while wanting more of the body than it holds is
// contradictory: a server honoring it would answer with that one byte.
const withoutRange = opts => ({ ...opts, headers: { ...opts.headers, Range: undefined } })

const stampTotal = res => {
  // `phases.total` is filled on `end`, which a cancelled request never emits,
  // and the timer does not record the cancel either.
  res.timings.phases.total = Date.now() - res.timings.start
}

const cancelDownload = (req, res) => {
  stampTotal(res)
  req.cancel()
}

// Destroying the IncomingMessage (not the promise) lets got treat the attempt
// as ECONNRESET and retry. `req.cancel()` would reject with CancelError.
const abortBodyForRetry = res => {
  stampTotal(res)
  res.destroy()
}

const keepFirstBytes = (req, res, maxBody) => {
  const chunks = []
  let read = 0
  // The cancel is not immediate, so chunks already in flight keep arriving.
  const onData = chunk => {
    // On an error got calls `setEncoding` on the response and drains it, so the
    // rest of a decompressing body arrives as text. The request is failing, and
    // `Buffer.concat` would throw inside got's drain, leaving it never settled.
    if (typeof chunk === 'string') return res.off('data', onData)
    chunks.push(chunk)
    if ((read += chunk.length) < maxBody) return
    res.off('data', onData)
    res.body = Buffer.concat(chunks, maxBody)
    cancelDownload(req, res)
  }
  res.on('data', onData)
}

// The count reaches `Buffer.concat` inside a stream callback, where a throw is
// uncatchable, so a value it cannot take is refused before the socket opens.
const assertMaxBody = maxBody => {
  if (maxBody === Infinity || (Number.isInteger(maxBody) && maxBody >= 0)) return
  throw new TypeError('`maxBody` needs to be a non-negative integer or `Infinity`.')
}

const reachableUrl = async (url, { maxBody = 0, ...opts } = {}) => {
  assertMaxBody(maxBody)
  if (opts.cache) assertCacheSupport()
  const followRedirect = opts.followRedirect ?? got.defaults.options.followRedirect
  const requestOpts = withRetryAfterCap(opts)
  const req = got(url, maxBody > RANGE_LENGTH ? withoutRange(requestOpts) : requestOpts)

  const redirectStatusCodes = []
  const redirectUrls = []
  let response

  req.on('response', res => {
    response = res
    if (!shouldAbortDownload(res, maxBody)) return
    if (willRetry(res)) return abortBodyForRetry(res)
    if (maxBody === 0) return cancelDownload(req, res)
    keepFirstBytes(req, res, maxBody)
  })

  req.on('redirect', res => {
    redirectUrls.push(res.url)
    redirectStatusCodes.push(res.statusCode)
  })

  // An `afterResponse` retry resolves with the final response without emitting
  // another outer `response` event, so the promise result supersedes the
  // listener's. The error carries one when nothing else did, as MaxRedirects does.
  let errorResponse
  try {
    response = await req
  } catch (error) {
    errorResponse = error.response
  }

  const resolvedResponse = toResponse(response ?? errorResponse)

  // A satisfied range stands for the whole entity only when the total size is
  // known. `bytes 0-0/*` (or any non-numeric total) must not become
  // `content-length: *`, which is not a length and replaces a valid partial one.
  if (resolvedResponse.statusCode === 206) {
    const contentRange = resolvedResponse.headers['content-range']
    if (typeof contentRange === 'string') {
      const total = contentRange.split('/').pop()
      if (/^\d+$/.test(total)) {
        resolvedResponse.statusCode = 200
        resolvedResponse.statusMessage = 'OK'
        resolvedResponse.headers['content-length'] = total
        resolvedResponse.headers['content-range'] = undefined
      }
    }
  }

  return {
    url,
    ...resolvedResponse,
    followRedirect,
    redirectUrls,
    redirectStatusCodes,
    requestUrl: url
  }
}

// While following, a 3xx is the hop the follow stopped at, never the destination.
const isReachable = ({ statusCode, followRedirect = true }) =>
  statusCode >= 200 && statusCode < (followRedirect ? 300 : 400)

module.exports = async (url, opts) => {
  if (/^\/\//.test(url)) url = `https:${url}`
  return reachableUrl(new URL(url).href, opts)
}

module.exports.isReachable = isReachable
module.exports.assertCacheSupport = assertCacheSupport
module.exports.loadCacheableRequestManifest = loadCacheableRequestManifest
