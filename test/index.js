'use strict'

const { once } = require('events')
const { Agent, createServer } = require('http')
const { setTimeout: setTimeoutAsync } = require('timers/promises')
const { Readable } = require('stream')
const { URL } = require('url')
const { promisify } = require('util')
const { createGzip, gzipSync, gunzipSync } = require('zlib')

const { default: listen } = require('async-listen')
const test = require('ava').default

const {
  LARGE_PAYLOAD,
  createTestServer,
  createEchoServer,
  createStatusServer,
  createRangeServer,
  createAssetServer
} = require('./_helpers')

const reachableUrl = require('..')

const { isReachable } = reachableUrl

test('resolve GET request', async t => {
  const url = `${await createEchoServer(t)}/get`
  const res = await reachableUrl(url)
  t.deepEqual(res.redirectUrls, [])
  t.deepEqual(res.redirectStatusCodes, [])
  t.is(res.url, url)
  t.is(200, res.statusCode)
  t.true(isReachable(res))
})

// The range request exists so a GET resolves at the headers, the way a HEAD does.
// A server that announces a body and never sends it would otherwise hold the call
// open until the timeout, once per attempt.
test('resolve as fast a HEAD', async t => {
  let hits = 0
  const timeout = 1000
  const url = await createTestServer(t, (req, res) => {
    hits++
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': LARGE_PAYLOAD.length
    })
    res.write(LARGE_PAYLOAD.subarray(0, 1))
  })

  const res = await reachableUrl(url, { timeout })

  t.is(res.statusCode, 200)
  t.true(isReachable(res))
  t.is(hits, 1)
  t.is(res.body, undefined)
  t.true(res.timings.phases.total < timeout)
})

test('resolve a github url', async t => {
  // GitHub's HTML edge sometimes takes longer than Ava's 10s default from CI.
  t.timeout(30000)
  const url = 'https://github.com/microlinkhq/splashy'
  const res = await reachableUrl(url)
  t.deepEqual(res.redirectUrls, [])
  t.deepEqual(res.redirectStatusCodes, [])
  t.is(res.url, url)
  // GitHub may answer the range with `Content-Range: bytes 0-0/*`; that stays 206.
  t.true(res.statusCode === 200 || res.statusCode === 206)
  if (res.headers['content-length'] !== undefined) {
    t.regex(String(res.headers['content-length']), /^\d+$/)
  }
  t.true(isReachable(res))
})

test('resolve multiple redirects', async t => {
  const url =
    'https://test-redirect-drab.vercel.app/?url=https%3A%2F%2Ftest-redirect-drab.vercel.app%3Furl%3Dhttps%253A%252F%252Ftest-redirect-drab.vercel.app%252F%253Furl%253Dhttps%253A%252F%252Fexample.com'
  const res = await reachableUrl(url)

  t.deepEqual(res.redirectUrls, [
    'https://test-redirect-drab.vercel.app/?url=https%3A%2F%2Ftest-redirect-drab.vercel.app%3Furl%3Dhttps%253A%252F%252Ftest-redirect-drab.vercel.app%252F%253Furl%253Dhttps%253A%252F%252Fexample.com',
    'https://test-redirect-drab.vercel.app/?url=https%3A%2F%2Ftest-redirect-drab.vercel.app%2F%3Furl%3Dhttps%3A%2F%2Fexample.com',
    'https://test-redirect-drab.vercel.app/?url=https://example.com'
  ])
  t.deepEqual(res.redirectStatusCodes, [302, 302, 302])
  t.is('https://example.com/', res.url)
  t.true(isReachable(res))
})

test('passing options', async t => {
  const url = 'https://test-redirect-drab.vercel.app?url=http%3A%2F%2Fexample.com%2F'
  const res = await reachableUrl(url, { followRedirect: false })
  t.is(302, res.statusCode)
  t.true(isReachable(res))
})

const createRedirectServer = (t, location = () => 'https://example.com') =>
  createTestServer(t, (req, res) => {
    res.writeHead(302, { location: location(req) })
    res.end()
  })

test('a redirect refused before connecting is not reachable', async t => {
  const url = await createRedirectServer(t)

  const res = await reachableUrl(url, {
    hooks: {
      beforeRedirect: [
        () => {
          throw new Error('Refusing to request a reserved address')
        }
      ]
    }
  })

  t.is(res.statusCode, 302)
  t.true(res.followRedirect)
  t.false(isReachable(res))
})

test('running out of redirects is not reachable', async t => {
  const url = await createRedirectServer(t, req => (req.url === '/' ? '/next' : '/'))

  const res = await reachableUrl(url, { maxRedirects: 1 })

  t.is(res.statusCode, 302)
  t.false(isReachable(res))
})

test('a redirect is the destination when redirects are not followed', async t => {
  const url = await createRedirectServer(t)

  const res = await reachableUrl(url, { followRedirect: false })

  t.is(res.statusCode, 302)
  t.false(res.followRedirect)
  t.true(isReachable(res))
})

test('isReachable treats a bare redirect status as unfinished', t => {
  t.true(isReachable({ statusCode: 200 }))
  t.false(isReachable({ statusCode: 404 }))
  t.false(isReachable({ statusCode: 302 }))
  t.true(isReachable({ statusCode: 302, followRedirect: false }))
})

test('afterResponse retry returns the final response', async t => {
  let hits = 0
  const url = await createTestServer(t, (req, res) => {
    hits++
    if (!req.headers.authorization) {
      res.writeHead(401)
      return res.end('unauthorized')
    }
    res.writeHead(200)
    res.end('ok')
  })

  const res = await reachableUrl(url, {
    maxBody: Infinity,
    hooks: {
      afterResponse: [
        (response, retry) =>
          response.statusCode === 401 ? retry({ headers: { authorization: 'fresh' } }) : response
      ]
    }
  })

  t.is(hits, 2)
  t.is(res.statusCode, 200)
  t.is(res.body.toString(), 'ok')
  t.true(isReachable(res))
})

test('resolve non encoding urls', async t => {
  const origin = await createEchoServer(t)

  const urlOne = `${origin}/anything/pr-experterna:-s-forsoker-ta-kommando-over-"svenskhet"-i-valfilm-fZlCYGEtZA`
  const resOne = await reachableUrl(urlOne)
  t.is(resOne.url, new URL(resOne.url).href)
  t.is(
    resOne.url,
    `${origin}/anything/pr-experterna:-s-forsoker-ta-kommando-over-%22svenskhet%22-i-valfilm-fZlCYGEtZA`
  )
  t.is(200, resOne.statusCode)
  t.true(isReachable(resOne))

  const urlTwo = `${origin}/anything/@Acegikmo/the-ever-so-lovely-bézier-curve-eb27514da3bf`
  const resTwo = await reachableUrl(urlTwo)
  t.is(resTwo.url, new URL(resTwo.url).href)
  t.is(resTwo.url, `${origin}/anything/@Acegikmo/the-ever-so-lovely-b%C3%A9zier-curve-eb27514da3bf`)
  t.is(200, resTwo.statusCode)
  t.true(isReachable(resTwo))
})

test('resolve already encoded urls', async t => {
  const origin = await createEchoServer(t)

  const url = `${origin}/anything/@Acegikmo/the-ever-so-lovely-b%C3%A9zier-curve-eb27514da3bf`
  const res = await reachableUrl(url)
  t.is(res.url, new URL(res.url).href)
  t.is(res.url, url)
  t.is(200, res.statusCode)
  t.true(isReachable(res))
})

test('keep original query search', async t => {
  const origin = await createEchoServer(t)

  const url = `${origin}/anything?screenshot&embed=screenshot.url&viewport.deviceScaleFactor=1&force`
  const res = await reachableUrl(url)
  t.is(res.url, url)

  t.is(200, res.statusCode)
  t.is(res.statusMessage, 'OK')
  t.true(Object.keys(res.headers).length > 0)
  t.truthy(res.headers['content-length'])
  t.falsy(res.headers['content-range'])
})

test("don't download the whole body", async t => {
  const body = 'x'.repeat(1024)
  const url = await createRangeServer(t, { body })

  const res = await reachableUrl(url)

  t.is(200, res.statusCode)
  t.is(res.statusMessage, 'OK')
  t.is(res.headers['content-length'], String(body.length))
  t.falsy(res.headers['content-range'])
  t.is(res.body.length, 1)
})

test('download jsut the first character from body', async t => {
  const url = await createRangeServer(t, { body: 'Hello, world' })

  const res = await reachableUrl(url)
  t.true(isReachable(res))
  t.is(res.body.toString(), 'H')
})

// RFC 7233 allows `*` when the total is unknown. That is not a Content-Length.
test('206 with an unknown content-range total keeps a numeric content-length', async t => {
  const url = await createTestServer(t, (req, res) => {
    res.writeHead(206, {
      'content-type': 'text/plain',
      'accept-ranges': 'bytes',
      'content-range': 'bytes 0-0/*',
      'content-length': '1'
    })
    res.end('X')
  })

  const res = await reachableUrl(url)

  t.is(res.statusCode, 206)
  t.is(res.headers['content-length'], '1')
  t.is(res.headers['content-range'], 'bytes 0-0/*')
  t.is(res.body.toString(), 'X')
  t.true(isReachable(res))
})

test('206 with a non-numeric content-range total is left alone', async t => {
  const url = await createTestServer(t, (req, res) => {
    res.writeHead(206, {
      'content-type': 'text/plain',
      'content-range': 'bytes 0-0/not-a-number',
      'content-length': '1'
    })
    res.end('X')
  })

  const res = await reachableUrl(url)

  t.is(res.statusCode, 206)
  t.is(res.headers['content-length'], '1')
  t.not(res.headers['content-length'], 'not-a-number')
})

// The server never reads `Range`, so it always answers with the whole entity.
const sendPayload = (res, statusCode = 200, headers = {}) => {
  res.writeHead(statusCode, {
    'content-type': 'application/octet-stream',
    'content-length': LARGE_PAYLOAD.length,
    ...headers
  })
  res.end(LARGE_PAYLOAD)
}

test('abort the download when the server ignores Range', async t => {
  let hits = 0
  const url = await createTestServer(t, (req, res) => {
    hits++
    sendPayload(res)
  })

  const res = await reachableUrl(url)

  t.is(res.statusCode, 200)
  t.true(isReachable(res))
  t.is(hits, 1)
  t.is(res.headers['content-length'], String(LARGE_PAYLOAD.length))
  t.is(res.body, undefined)
})

test('abort the download after a retry strips Range', async t => {
  let hits = 0
  const ranges = []
  const url = await createTestServer(t, (req, res) => {
    ranges.push(req.headers.range)
    if (++hits === 1) return res.writeHead(500, { 'content-type': 'text/plain' }).end('error')
    sendPayload(res)
  })

  const res = await reachableUrl(url)

  t.deepEqual(ranges, ['bytes=0-0', undefined])

  t.is(res.statusCode, 200)
  t.true(isReachable(res))
  t.is(hits, 2)
  t.is(res.body, undefined)
})

// A retryable 5xx used to wait for the body so got could throw HTTPError.
// A server that never ends that body held the call open forever (no cancel,
// no retry). Destroying the unread body yields ECONNRESET, which got retries.
// `write` puts the status on the wire: `writeHead` alone stays corked, so the
// client never sees a response to abort.
test('abort a hanging retryable 5xx and retry', async t => {
  let hits = 0
  const url = await createTestServer(t, (req, res) => {
    hits++
    if (hits === 1) {
      res.writeHead(503, { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' })
      res.write('unavailable')
      return
    }
    sendPayload(res)
  })

  const res = await reachableUrl(url)

  t.is(res.statusCode, 200)
  t.true(isReachable(res))
  t.is(hits, 2)
  t.is(res.body, undefined)
})

// The byte is the flush. A `content-length` without a write never leaves
// Node's corked response.
test('abort a hanging 5xx once got will not retry', async t => {
  let hits = 0
  const url = await createTestServer(t, (req, res) => {
    hits++
    res.writeHead(500, {
      'content-type': 'application/octet-stream',
      'content-length': LARGE_PAYLOAD.length
    })
    res.write(LARGE_PAYLOAD.subarray(0, 1))
  })

  const res = await reachableUrl(url)

  t.is(res.statusCode, 500)
  t.false(isReachable(res))
  t.is(hits, 2)
  t.is(res.body, undefined)
})

// got stops retrying once the limit is reached, so the last attempt is abortable
// even though its status is in `retry.statusCodes`.
test('abort the download on a 5xx got will not retry', async t => {
  let hits = 0
  const url = await createTestServer(t, (req, res) => {
    hits++
    sendPayload(res, 500)
  })

  const res = await reachableUrl(url)

  t.is(res.statusCode, 500)
  t.false(isReachable(res))
  t.is(hits, 2)
  t.is(res.body, undefined)
})

test('abort the download on a 413 got will not retry', async t => {
  let hits = 0
  const url = await createTestServer(t, (req, res) => {
    hits++
    sendPayload(res, 413)
  })

  const res = await reachableUrl(url)

  t.is(res.statusCode, 413)
  t.is(hits, 1)
  t.is(res.body, undefined)
})

const MEGABYTE = 1024 * 1024

const RETRIED_POST = { method: 'POST', timeout: 3000, retry: { methods: ['POST'] } }

const createUnavailableOnceServer = async t => {
  const received = []
  const url = await createTestServer(t, (req, res) => {
    let body = ''
    req.on('data', chunk => (body += chunk))
    req.on('end', () => {
      received.push(body)
      res.writeHead(received.length === 1 ? 503 : 200).end('ok')
    })
  })
  return { url, received }
}

const createEndlessServer = async t => {
  const sent = { bytes: 0 }
  const url = await createTestServer(t, async (req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 100 * MEGABYTE })
    const chunk = Buffer.alloc(64 * 1024, 'x')
    while (!res.destroyed && sent.bytes < 100 * MEGABYTE) {
      sent.bytes += chunk.length
      if (!res.write(chunk)) await Promise.race([once(res, 'drain'), once(res, 'close')])
    }
    res.end()
  })
  return { url, sent }
}

for (const maxBody of [0, 1, 1024]) {
  test(`a 100MB response is cut early with maxBody ${maxBody}`, async t => {
    const { url, sent } = await createEndlessServer(t)

    const res = await reachableUrl(url, { maxBody })
    await setTimeoutAsync(100)

    t.is(res.statusCode, 200)
    t.is(res.body?.length ?? 0, maxBody)
    t.true(sent.bytes < 20 * MEGABYTE, `server sent ${sent.bytes} bytes`)
  })
}

test('a retry after a redirect continues from the redirected url', async t => {
  const requested = []
  const url = await createTestServer(t, (req, res) => {
    requested.push(req.url)
    if (req.url === '/') return res.writeHead(302, { location: '/final' }).end()
    if (requested.length === 2) return res.writeHead(503).end()
    sendPayload(res)
  })

  const res = await reachableUrl(url)

  t.is(res.statusCode, 200)
  t.deepEqual(requested, ['/', '/final', '/final'])
  t.deepEqual(res.redirectStatusCodes, [302])
  t.is(res.redirectUrls.length, 1)
})

test('a method that can have a body is sent without one', async t => {
  const methods = []
  const url = await createTestServer(t, (req, res) => {
    methods.push(req.method)
    sendPayload(res)
  })

  const res = await reachableUrl(url, { method: 'POST', timeout: 1000 })

  t.is(res.statusCode, 200)
  t.deepEqual(methods, ['POST'])
})

test('a retried method that can have a body is sent again', async t => {
  let hits = 0
  const url = await createTestServer(t, (req, res) => {
    if (++hits === 1) return res.writeHead(503).end()
    sendPayload(res)
  })

  const res = await reachableUrl(url, {
    method: 'POST',
    timeout: 3000,
    retry: { methods: ['POST'] }
  })

  t.is(res.statusCode, 200)
  t.is(hits, 2)
})

test('a payload is sent', async t => {
  let received = ''
  const url = await createTestServer(t, (req, res) => {
    req.on('data', chunk => (received += chunk))
    req.on('end', () => sendPayload(res))
  })

  const res = await reachableUrl(url, { method: 'POST', json: { foo: 'bar' }, timeout: 1000 })

  t.is(res.statusCode, 200)
  t.is(received, '{"foo":"bar"}')
})

for (const maxBody of [0, Infinity]) {
  for (const [name, createBody] of [
    ['stream', () => Readable.from(['hi'])],
    ['web stream', () => new Blob(['hi']).stream()],
    ['generator', () => ['hi'].values()]
  ]) {
    test(`a ${name} body is sent once with maxBody ${maxBody}`, async t => {
      const { url, received } = await createUnavailableOnceServer(t)

      const res = await reachableUrl(url, { ...RETRIED_POST, maxBody, body: createBody() })

      t.is(res.statusCode, 503)
      t.deepEqual(received, ['hi'])
    })
  }

  test(`a fresh stream set before a retry is sent with maxBody ${maxBody}`, async t => {
    const { url, received } = await createUnavailableOnceServer(t)

    const res = await reachableUrl(url, {
      ...RETRIED_POST,
      maxBody,
      body: Readable.from(['hi']),
      hooks: {
        beforeRetry: [
          ({ options }) => {
            options.body = Readable.from(['again'])
          }
        ]
      }
    })

    t.is(res.statusCode, 200)
    t.deepEqual(received, ['hi', 'again'])
  })

  for (const [name, options] of [
    ['json', { json: { foo: 'bar' } }],
    ['form', { form: { foo: 'bar' } }],
    ['string', { body: 'x'.repeat(MEGABYTE) }],
    ['missing', {}]
  ]) {
    test(`a ${name} body is sent again on a retry with maxBody ${maxBody}`, async t => {
      const { url, received } = await createUnavailableOnceServer(t)

      const res = await reachableUrl(url, { ...RETRIED_POST, ...options, maxBody })

      t.is(res.statusCode, 200)
      t.is(received.length, 2)
      t.is(received[1], received[0])
      t.is(received[0].length > 0, name !== 'missing')
    })
  }

  test(`responseType and resolveBodyOnly keep a Buffer with maxBody ${maxBody}`, async t => {
    const url = await createTestServer(t, (req, res) => res.end('{}'))

    const res = await reachableUrl(url, {
      maxBody: maxBody || 1024,
      responseType: 'json',
      resolveBodyOnly: true
    })

    t.is(res.statusCode, 200)
    t.deepEqual(res.body, Buffer.from('{}'))
  })
}

for (const [name, createOptions] of [
  ['a cut download', () => ({})],
  ['a whole download', () => ({ cache: new Map() })],
  ['a hooked retry', () => ({ cache: new Map(), hooks: { beforeRetry: [() => {}] } })]
]) {
  test(`a retry that dies on the network keeps the status on ${name}`, async t => {
    const ranges = []
    const url = await createTestServer(t, (req, res) => {
      ranges.push(req.headers.range)
      if (ranges.length === 1) return res.writeHead(503).end('unavailable')
      req.socket.destroy()
    })

    const res = await reachableUrl(url, createOptions())

    t.is(res.statusCode, 503)
    t.deepEqual(ranges, ['bytes=0-0', undefined])
  })
}

test('a user beforeRetry hook runs on a whole download', async t => {
  const url = await createTestServer(t, (req, res) => res.writeHead(503).end())
  let retries = 0

  await reachableUrl(url, { maxBody: Infinity, hooks: { beforeRetry: [() => ++retries] } })

  t.is(retries, 1)
})

test('a whole download that never gets a response resolves as not found', async t => {
  const url = await createTestServer(t, req => req.socket.destroy())

  const res = await reachableUrl(url, { maxBody: Infinity })

  t.is(res.statusCode, 404)
  t.is(res.body, undefined)
})

for (const body of [{ foo: 'bar' }, 'héllo']) {
  test(`an afterResponse hook keeps its ${typeof body} body`, async t => {
    const url = await createTestServer(t, (req, res) => sendPayload(res))

    const res = await reachableUrl(url, {
      hooks: {
        afterResponse: [
          response => {
            response.body = body
            return response
          }
        ]
      }
    })

    t.is(res.statusCode, 200)
    t.is(res.body, body)
  })
}

for (const maxBody of [0, Infinity]) {
  test(`an option got throws on resolves as not found with maxBody ${maxBody}`, async t => {
    const res = await reachableUrl('https://example.com', { url: 'https://example.com', maxBody })

    t.is(res.statusCode, 404)
  })
}

for (const maxBody of [0, 1024]) {
  test(`a cut download is timed with maxBody ${maxBody}`, async t => {
    const { url } = await createEndlessServer(t)

    const res = await reachableUrl(url, { maxBody })

    t.true(res.timings.phases.total >= 0)
  })
}

test('maxBody Infinity keeps the body of a retry that is declined', async t => {
  const url = await createTestServer(t, (req, res) =>
    res.writeHead(503, { 'retry-after': '3600' }).end('unavailable')
  )

  const res = await reachableUrl(url, { maxBody: Infinity, timeout: 3000 })

  t.is(res.statusCode, 503)
  t.is(res.body.toString(), 'unavailable')
})

test('a whole download records its redirects', async t => {
  const url = await createTestServer(t, (req, res) => {
    if (req.url === '/') return res.writeHead(302, { location: '/final' }).end()
    sendPayload(res)
  })

  const res = await reachableUrl(url, { cache: new Map() })

  t.deepEqual(res.redirectStatusCodes, [302])
  t.is(res.redirectUrls.length, 1)
})

test('a compressed body is kept as sent', async t => {
  const url = await createTestServer(t, (req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip' })
    res.end(gzipSync('hello'))
  })

  const res = await reachableUrl(url, { maxBody: Infinity })

  t.is(gunzipSync(res.body).toString(), 'hello')
})

for (const maxBody of [0, Infinity]) {
  for (const hook of ['init', 'beforeRequest']) {
    for (const [name, createBody] of [
      ['string', () => 'hk'],
      ['stream', () => Readable.from(['hk'])]
    ]) {
      test(`a ${name} body set by ${hook} is sent with maxBody ${maxBody}`, async t => {
        const { url, received } = await createUnavailableOnceServer(t)

        await reachableUrl(url, {
          method: 'POST',
          timeout: 3000,
          maxBody,
          hooks: {
            [hook]: [
              options => {
                options.body = createBody()
              }
            ]
          }
        })

        t.deepEqual(received, ['hk'])
      })
    }
  }

  test(`a stream body set by init is not replayed with maxBody ${maxBody}`, async t => {
    const { url, received } = await createUnavailableOnceServer(t)

    const res = await reachableUrl(url, {
      ...RETRIED_POST,
      maxBody,
      hooks: {
        init: [
          options => {
            options.body = Readable.from(['hk'])
          }
        ]
      }
    })

    t.is(res.statusCode, 503)
    t.deepEqual(received, ['hk'])
  })

  for (const status of [302, 307]) {
    test(`a POST without a body follows a ${status} with maxBody ${maxBody}`, async t => {
      const requested = []
      const url = await createTestServer(t, (req, res) => {
        requested.push(`${req.method} ${req.url}`)
        if (req.url === '/') return res.writeHead(status, { location: '/final' }).end()
        sendPayload(res)
      })

      const res = await reachableUrl(url, {
        method: 'POST',
        methodRewriting: false,
        timeout: 3000,
        maxBody
      })

      t.is(res.statusCode, 200)
      t.deepEqual(requested, ['POST /', 'POST /final'])
    })
  }
}

for (const maxBody of [0, 1024]) {
  test(`cache added by init keeps the whole body with maxBody ${maxBody}`, async t => {
    const url = await createTestServer(t, (req, res) => sendPayload(res))
    const cache = new Map()

    const res = await reachableUrl(url, {
      maxBody,
      hooks: {
        init: [
          options => {
            options.cache = cache
          }
        ]
      }
    })

    t.is(res.body.length, LARGE_PAYLOAD.length)
  })

  test(`an afterResponse hook added by init runs with maxBody ${maxBody}`, async t => {
    const url = await createTestServer(t, (req, res) => sendPayload(res))
    let seen

    await reachableUrl(url, {
      maxBody,
      hooks: {
        init: [
          options => {
            options.hooks = {
              ...options.hooks,
              afterResponse: [
                response => {
                  seen = response.body.length
                  return response
                }
              ]
            }
          }
        ]
      }
    })

    t.is(seen, LARGE_PAYLOAD.length)
  })
}

test('a stream body is sent when init adds cache', async t => {
  const { url, received } = await createUnavailableOnceServer(t)

  await reachableUrl(url, {
    method: 'POST',
    timeout: 3000,
    body: Readable.from(['hi']),
    hooks: {
      init: [
        options => {
          options.cache = new Map()
        }
      ]
    }
  })

  t.deepEqual(received, ['hi'])
})

test('a fresh iterator set before a retry is not replayed on the next one', async t => {
  const received = []
  const url = await createTestServer(t, (req, res) => {
    let body = ''
    req.on('data', chunk => (body += chunk))
    req.on('end', () => {
      received.push(body)
      res.writeHead(503).end()
    })
  })
  let replaced = false

  const res = await reachableUrl(url, {
    method: 'POST',
    timeout: 3000,
    retry: { methods: ['POST'], limit: 3 },
    body: ['first'].values(),
    hooks: {
      beforeRetry: [
        ({ options }) => {
          if (replaced) return
          replaced = true
          options.body = ['second'].values()
        }
      ]
    }
  })

  t.is(res.statusCode, 503)
  t.deepEqual(received, ['first', 'second'])
})

test('a fresh stream set before a redirect is not replayed on a retry', async t => {
  const received = []
  const url = await createTestServer(t, (req, res) => {
    let body = ''
    req.on('data', chunk => (body += chunk))
    req.on('end', () => {
      received.push(body)
      if (req.url === '/') return res.writeHead(307, { location: '/final' }).end()
      res.writeHead(503).end()
    })
  })

  const res = await reachableUrl(url, {
    ...RETRIED_POST,
    methodRewriting: false,
    body: Readable.from(['first']),
    hooks: {
      beforeRedirect: [
        options => {
          options.body = Readable.from(['second'])
        }
      ]
    }
  })

  t.is(res.statusCode, 503)
  t.deepEqual(received, ['first', 'second'])
})

test('a null timeout is no timeout', async t => {
  const url = await createTestServer(t, (req, res) => sendPayload(res))

  const res = await reachableUrl(url, { timeout: null })

  t.is(res.statusCode, 200)
})

test('invalid got options resolve as not found', async t => {
  const res = await reachableUrl('https://example.com', { timeout: 'soon' })

  t.is(res.statusCode, 404)
})

test('afterResponse hooks run when the server ignores Range', async t => {
  const url = await createTestServer(t, (req, res) => sendPayload(res))
  let seen

  await reachableUrl(url, {
    hooks: {
      afterResponse: [
        response => {
          seen = response.body.length
          return response
        }
      ]
    }
  })

  t.is(seen, LARGE_PAYLOAD.length)
})

test('maxBody keeps the first bytes of an ignored Range', async t => {
  const url = await createTestServer(t, (req, res) => sendPayload(res))

  const res = await reachableUrl(url, { maxBody: 64 })

  t.is(res.statusCode, 200)
  t.deepEqual(res.body, LARGE_PAYLOAD.subarray(0, 64))
  // The whole point: the bytes arrive without the entity behind them.
  t.is(res.headers['content-length'], String(LARGE_PAYLOAD.length))
})

test('maxBody spans several chunks', async t => {
  const url = await createTestServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 6 })
    res.write('ab')
    setTimeout(() => res.write('cd'), 20)
    setTimeout(() => res.end('ef'), 40)
  })

  const res = await reachableUrl(url, { maxBody: 4 })

  t.is(res.body.toString(), 'abcd')
})

// The count reaches `Buffer.concat` inside a stream callback, where the throw
// would take the process down instead of the promise.
test('maxBody rejects a count Buffer cannot take', async t => {
  for (const maxBody of [-1, 0.5, '1', null, NaN]) {
    await t.throwsAsync(reachableUrl('https://example.com', { maxBody }), {
      instanceOf: TypeError
    })
  }
})

test('maxBody leaves an entity that already fits', async t => {
  const url = await createAssetServer(t, { body: 'ab' })

  const res = await reachableUrl(url, { maxBody: 64 })

  t.is(res.body.toString(), 'ab')
})

// Asking for one byte while wanting more would have a compliant server answer
// 206 with that byte, so the range has to go.
test('maxBody above the range keeps the whole body and drops the Range header', async t => {
  let range = 'unset'
  const url = await createTestServer(t, (req, res) => {
    range = req.headers.range
    sendPayload(res)
  })

  const res = await reachableUrl(url, { maxBody: Infinity })
  t.is(range, undefined)
  t.is(res.statusCode, 200)
  t.deepEqual(res.body, LARGE_PAYLOAD)

  await reachableUrl(url)
  t.is(range, 'bytes=0-0')
})

test('handle DNS errors', async t => {
  const url =
    'http://android-app/com.twitter.android/twitter/user?ref_src=twsrc%5Egoogle%7Ctwcamp%5Eandroidseo%7Ctwgr%5Eprofile&screen_name=Kikobeats'
  const res = await reachableUrl(url)
  t.is(res.url, url)
  t.is(res.statusCode, 404)
  t.is(res.statusMessage, 'Not Found')
  t.is(Object.keys(res.headers).length, 0)
  t.false(isReachable(res))
})

test('keep original request url', async t => {
  const url = 'http://cdn.jsdelivr.net/npm/@microlink/mql@0.6.11/src/browser.js'
  const res = await reachableUrl(url)
  t.is(res.requestUrl, 'http://cdn.jsdelivr.net/npm/@microlink/mql@0.6.11/src/browser.js')
})

test('resolve url redirections', async t => {
  const url =
    'https://test-redirection.vercel.app/?url=https%3A%2F%2Fmicrolink.io%3Fref%3Dproduchunt'
  const res = await reachableUrl(url)
  t.is(res.url, 'https://microlink.io/?ref=produchunt')
})

test('resolve CDN url', async t => {
  const url = '//yastatic.net/iconostasis/_/wT9gfGZZ80sP0VsoR6dgDyXJf2Y.png'
  const res = await reachableUrl(url)
  t.is(res.url, 'https://yastatic.net/iconostasis/_/wT9gfGZZ80sP0VsoR6dgDyXJf2Y.png')
})

test('fast unreachable request resolution', async t => {
  t.timeout(1000)
  const url = `${await createStatusServer(t, 404)}/`
  const res = await reachableUrl(url)
  t.is(res.url, url)
  t.false(isReachable(res))
})

test('header `content-length` is present', async t => {
  const url = 'https://cdn.microlink.io/file-examples/sample.csv'
  const res = await reachableUrl(url)
  t.is(res.url, url)
  t.true(isReachable(res))
  t.truthy(res.headers['content-length'])
  t.falsy(res.headers['content-range'])
})

const retryAfterServer = (t, retryAfter) => {
  const state = { hits: 0 }
  return createTestServer(t, (req, res) => {
    if (++state.hits === 1) return sendPayload(res, 503, { 'retry-after': retryAfter })
    sendPayload(res)
  }).then(url => ({ url, state }))
}

const settlesWithin = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error('never settled')), ms))
  ])

test('a retry-after longer than the timeout answers the status without retrying', async t => {
  const { url, state } = await retryAfterServer(t, '3600')

  const res = await settlesWithin(reachableUrl(url, { timeout: 4000 }), 3000)

  t.is(res.statusCode, 503)
  t.false(isReachable(res))
  t.is(state.hits, 1)
})

test('a retry-after with no timeout answers the status without retrying', async t => {
  const { url, state } = await retryAfterServer(t, '3600')

  const res = await settlesWithin(reachableUrl(url), 3000)

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

test('a retry-after date beyond the timeout answers the status without retrying', async t => {
  const { url, state } = await retryAfterServer(t, new Date(Date.now() + 3600000).toUTCString())

  const res = await settlesWithin(reachableUrl(url, { timeout: 4000 }), 3000)

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

test('a retry-after within the timeout is retried', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(reachableUrl(url, { timeout: 4000 }), 3000)

  t.is(res.statusCode, 200)
  t.is(state.hits, 2)
})

test('a retry-after longer than the timeout is not retried when the body is requested', async t => {
  const { url, state } = await retryAfterServer(t, '3600')

  const res = await settlesWithin(reachableUrl(url, { timeout: 4000, maxBody: 2 }), 3000)

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

test('a retry-after beyond the timeout on a hanging body answers the status', async t => {
  let hits = 0
  const url = await createTestServer(t, (req, res) => {
    hits++
    res.writeHead(503, {
      'content-type': 'application/octet-stream',
      'content-length': LARGE_PAYLOAD.length,
      'retry-after': '3600'
    })
    res.write(LARGE_PAYLOAD.subarray(0, 1))
  })

  const res = await settlesWithin(reachableUrl(url, { timeout: 4000 }), 3000)

  t.is(res.statusCode, 503)
  t.is(hits, 1)
})

test('a retry-after within a request timeout object is retried', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(reachableUrl(url, { timeout: { request: 4000 } }), 3000)

  t.is(res.statusCode, 200)
  t.is(state.hits, 2)
})

test('a retry-after within a connect timeout is retried', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(reachableUrl(url, { timeout: { connect: 4000 } }), 3000)

  t.is(res.statusCode, 200)
  t.is(state.hits, 2)
})

test('a retry-after between the connect and request timeouts is not retried', async t => {
  const { url, state } = await retryAfterServer(t, '2')

  const res = await settlesWithin(
    reachableUrl(url, { timeout: { request: 10000, connect: 1000 } }),
    3000
  )

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

test('a retry-after between the request and connect timeouts is not retried', async t => {
  const { url, state } = await retryAfterServer(t, '2')

  const res = await settlesWithin(
    reachableUrl(url, { timeout: { request: 1000, connect: 10000 } }),
    3000
  )

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

test('a NaN connect timeout does not discard the request cap', async t => {
  const { url, state } = await retryAfterServer(t, '3600')

  const res = await settlesWithin(
    reachableUrl(url, { timeout: { request: 4000, connect: NaN } }),
    3000
  )

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

test('a NaN connect timeout still retries inside the request cap', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(
    reachableUrl(url, { timeout: { request: 4000, connect: NaN } }),
    3000
  )

  t.is(res.statusCode, 200)
  t.is(state.hits, 2)
})

test('a zero connect timeout caps retry-after when request is longer', async t => {
  let hits = 0
  const url = await createTestServer(t, (req, res) => {
    hits++
    res.writeHead(hits === 1 ? 503 : 200, {
      'content-type': 'text/plain',
      'content-length': 1,
      'retry-after': '1'
    })
    res.end('x')
  })

  const res = await settlesWithin(
    reachableUrl(url, { timeout: { request: 10000, connect: 0 } }),
    3000
  )

  t.is(res.statusCode, 503)
  t.is(hits, 1)
})

test('an explicit maxRetryAfter of 0 is not replaced by the timeout', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(
    reachableUrl(url, { timeout: 4000, retry: { maxRetryAfter: 0 } }),
    3000
  )

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

test('an explicit maxRetryAfter allows a retry when no timeout is set', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(reachableUrl(url, { retry: { maxRetryAfter: 4000 } }), 3000)

  t.is(res.statusCode, 200)
  t.is(state.hits, 2)
})

test('a numeric retry limit of 0 does not retry', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(reachableUrl(url, { timeout: 4000, retry: 0 }), 3000)

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

test('a numeric retry limit still retries within the timeout', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(reachableUrl(url, { timeout: 4000, retry: 2 }), 3000)

  t.is(res.statusCode, 200)
  t.is(state.hits, 2)
})

test('a retry limit of 0 in an options object does not retry', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(reachableUrl(url, { timeout: 4000, retry: { limit: 0 } }), 3000)

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

test('an empty retry methods list does not retry', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(
    reachableUrl(url, { timeout: 4000, retry: { methods: [] } }),
    3000
  )

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

test('an empty retry statusCodes list does not retry', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(
    reachableUrl(url, { timeout: 4000, retry: { statusCodes: [] } }),
    3000
  )

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

test('a calculateDelay that returns 0 does not retry', async t => {
  const { url, state } = await retryAfterServer(t, '1')

  const res = await settlesWithin(
    reachableUrl(url, { timeout: 4000, retry: { calculateDelay: () => 0 } }),
    3000
  )

  t.is(res.statusCode, 503)
  t.is(state.hits, 1)
})

const refusedUrl = async () => {
  const server = createServer()
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' })
  await promisify(server.close.bind(server))()
  return `http://127.0.0.1:${port}`
}

test('an empty errorCodes list is not retried', async t => {
  const url = await refusedUrl()
  let retries = 0

  await settlesWithin(
    reachableUrl(url, {
      timeout: 1000,
      retry: { errorCodes: [] },
      hooks: {
        beforeRetry: [
          () => {
            retries++
          }
        ]
      }
    }),
    3000
  )

  t.is(retries, 0)
})

const STALL_TIMEOUT = 100

// Holding the event loop past the timeout while the parser has not yet fed the
// burst to zlib makes the timeout fire before any of it is inflated.
class StallingAgent extends Agent {
  createConnection (...args) {
    const socket = super.createConnection(...args)
    let stalled = false
    socket.on('data', chunk => {
      if (stalled || chunk.length < 1024) return
      stalled = true
      const until = Date.now() + STALL_TIMEOUT * 2
      while (Date.now() < until);
    })
    return socket
  }
}

test('maxBody settles when a timeout cuts a compressed body still inflating', async t => {
  const url = await createTestServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' })
    const gzip = createGzip()
    gzip.pipe(res)
    gzip.write('a')
    gzip.flush()
    setTimeout(() => {
      gzip.write(Buffer.alloc(16 * 1024 * 1024))
      gzip.flush()
    }, 20)
  })

  const firstBytes = Buffer.concat([Buffer.from('a'), Buffer.alloc(1023)])

  // A timeout that loses the race to zlib meets `maxBody` with bytes, as any
  // request would, so a few attempts make sure some of them drain as text.
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await settlesWithin(
      reachableUrl(url, {
        agent: { http: new StallingAgent() },
        decompress: true,
        maxBody: 1024,
        retry: 0,
        timeout: { request: STALL_TIMEOUT }
      }),
      3000
    )
    t.is(res.statusCode, 200)
    if (res.body !== undefined) t.deepEqual(res.body, firstBytes)
  }
})
