'use strict'

const { URL } = require('url')

const RANGE_LENGTH = 1

const got = require('got').default.extend({
  decompress: false,
  responseType: 'buffer',
  retry: { limit: 1 },
  headers: {
    Range: `bytes=0-${RANGE_LENGTH - 1}`
  },
  hooks: {
    beforeRetry: [
      ({ options }) => {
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

// A NaN limit makes `Math.min` return NaN, and no `retry-after` is longer than NaN.
const numericTimeout = limit => typeof limit === 'number' && !Number.isNaN(limit)

const toTimeout = timeout => {
  if (typeof timeout === 'number') timeout = { request: timeout }
  if (typeof timeout !== 'object' || timeout === null) return timeout ?? undefined
  return Object.fromEntries(Object.entries(timeout).filter(([, value]) => !Number.isNaN(value)))
}

// got caps `retry-after` at the `request` timeout, and does not cap it without
// one: a 503 with `retry-after: 3600` would sleep an hour.
const retryAfterLimit = timeout => {
  const limits = [timeout?.request, timeout?.connect].filter(numericTimeout)
  return limits.length === 0 ? 0 : Math.min(...limits)
}

const toGotOptions = opts => {
  const timeout = toTimeout(opts.timeout)
  const retry = typeof opts.retry === 'number' ? { limit: opts.retry } : opts.retry
  return {
    ...opts,
    timeout,
    responseType: 'buffer',
    resolveBodyOnly: false,
    retry: { ...retry, maxRetryAfter: retry?.maxRetryAfter ?? retryAfterLimit(timeout) }
  }
}

// Asking for a range while wanting more of the body than it holds is
// contradictory: a server honoring it would answer with that one byte.
const withoutRange = opts => ({ ...opts, headers: { ...opts.headers, Range: undefined } })

const stampTotal = res => {
  // `phases.total` is filled on `end`, which a cut download never emits.
  res.timings.phases.total = Date.now() - res.timings.start
}

// A cache entry is written on `end`, `maxBody: Infinity` asked for the entity,
// and got runs `afterResponse` hooks over a body it has read, so none can be cut.
const needsWholeBody = ({ cache, hooks }, maxBody) =>
  Boolean(cache) || maxBody === Infinity || Boolean(hooks?.afterResponse?.length)

// An `afterResponse` hook can set any body, so only the bytes got read are wrapped.
const toBuffer = body =>
  body instanceof Uint8Array ? Buffer.from(body.buffer, body.byteOffset, body.byteLength) : body

// A retry that dies on the network leaves an error without the response that caused it.
const download = async (url, opts, onRedirect) => {
  let retried
  const keepRetried = error => {
    retried = error.response ?? retried
  }
  const beforeRetry = [...(opts.hooks?.beforeRetry ?? []), keepRetried]
  const req = got(url, { ...opts, hooks: { ...opts.hooks, beforeRetry } })
  req.on('redirect', onRedirect)
  const response = await req.catch(error => error.response ?? retried)
  if (response) response.body = toBuffer(response.body)
  return response
}

// Uploading one of these consumes it, so sending it again would send nothing.
const isConsumedByUpload = body =>
  typeof body?.pipe === 'function' ||
  typeof body?.next === 'function' ||
  body instanceof ReadableStream

const probe = (url, opts, maxBody, onRedirect) =>
  new Promise(resolve => {
    let response

    const attempt = stream => {
      const chunks = []
      let read = 0

      const settle = body => {
        if (body !== undefined) response.body = body
        else stampTotal(response)
        resolve(response)
        stream.destroy()
      }

      const keepChunk = chunk => {
        chunks.push(chunk)
        read += chunk.length
        if (maxBody > 0 && read >= maxBody) settle(Buffer.concat(chunks, maxBody))
      }

      stream.on('redirect', onRedirect)
      stream.on('response', res => {
        response = res
        // The error the cut raises is what got retries, without reading the body.
        if (willRetry(res)) return res.destroy()
        if (maxBody === 0 && !honoredRange(res)) return settle()
        stream.on('data', keepChunk)
        stream.on('end', () => settle(Buffer.concat(chunks)))
      })
      stream.on('retry', (retryCount, error, createRetryStream) => {
        const { body } = error.options
        if (body === opts.body && isConsumedByUpload(body)) return resolve(response)
        attempt(createRetryStream())
      })
      stream.on('error', error => resolve(response ?? error.response))
      // got ends a request that owns its body, and ending it twice fails it.
      if (!stream.isReadonly) stream.end()
    }

    attempt(got.stream(url, { ...opts, throwHttpErrors: false }))
  }).catch(() => undefined)

// The count reaches `Buffer.concat` inside a stream callback, where a throw is
// uncatchable, so a value it cannot take is refused before the socket opens.
const assertMaxBody = maxBody => {
  if (maxBody === Infinity || (Number.isInteger(maxBody) && maxBody >= 0)) return
  throw new TypeError('`maxBody` needs to be a non-negative integer or `Infinity`.')
}

const reachableUrl = async (url, { maxBody = 0, ...opts } = {}) => {
  assertMaxBody(maxBody)
  const followRedirect = opts.followRedirect ?? got.defaults.options.followRedirect
  const gotOpts = toGotOptions(opts)
  const requestOpts = maxBody > RANGE_LENGTH ? withoutRange(gotOpts) : gotOpts

  const redirectStatusCodes = []
  const redirectUrls = []
  const onRedirect = (updatedOptions, res) => {
    redirectUrls.push(res.url)
    redirectStatusCodes.push(res.statusCode)
  }

  const response = needsWholeBody(opts, maxBody)
    ? await download(url, requestOpts, onRedirect)
    : await probe(url, requestOpts, maxBody, onRedirect)

  const resolvedResponse = toResponse(response)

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
