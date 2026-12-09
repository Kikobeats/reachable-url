'use strict'

const { Worker } = require('worker_threads')
const { once } = require('events')
const { default: test } = require('ava')

const reachableUrl = require('..')

const FLOODING_COMPRESSED_SERVER = `
const { createServer } = require('http')
const zlib = require('zlib')
const { parentPort, workerData } = require('worker_threads')
const COMPRESSORS = {
  gzip: () => [zlib.createGzip(), zlib.constants.Z_SYNC_FLUSH],
  deflate: () => [zlib.createDeflate(), zlib.constants.Z_SYNC_FLUSH],
  br: () => [zlib.createBrotliCompress(), zlib.constants.BROTLI_OPERATION_FLUSH]
}
const responses = []
parentPort.on('message', () => {
  for (const [compressor, flushKind] of responses) {
    const flood = setInterval(() => {
      compressor.write(workerData.flood)
      compressor.flush(flushKind)
    }, 5)
    compressor.once('close', () => clearInterval(flood))
  }
})
const server = createServer((_, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.setHeader('content-encoding', workerData.encoding)
  const [compressor, flushKind] = COMPRESSORS[workerData.encoding]()
  compressor.pipe(res)
  res.on('close', () => compressor.destroy())
  compressor.write('<html>')
  compressor.flush(flushKind)
  responses.push([compressor, flushKind])
}).listen(0, () => parentPort.postMessage(server.address().port))
`

const FLOOD = '<p>' + 'flooded paragraph '.repeat(2000) + '</p>'

const TIMEOUT = 1000
const STALL = 500
const MAX_BODY = 1024

const runFloodingCompressedServer = async (t, encoding) => {
  const worker = new Worker(FLOODING_COMPRESSED_SERVER, {
    eval: true,
    workerData: { encoding, flood: FLOOD }
  })
  t.teardown(() => worker.terminate())
  const [port] = await once(worker, 'message')
  return { worker, url: `http://localhost:${port}` }
}

const floodWhileStalledAcrossTimeout = worker =>
  setTimeout(() => {
    worker.postMessage('flood')
    const end = Date.now() + STALL
    while (Date.now() < end);
  }, TIMEOUT - STALL / 2)

for (const encoding of ['gzip', 'deflate', 'br']) {
  test.serial(`maxBody settles a ${encoding} body whose timeout fires with decoded output still queued`, async t => {
    t.timeout(TIMEOUT * 5)
    const { worker, url } = await runFloodingCompressedServer(t, encoding)
    floodWhileStalledAcrossTimeout(worker)

    const res = await reachableUrl(url, {
      maxBody: MAX_BODY,
      decompress: true,
      timeout: { request: TIMEOUT },
      retry: 0
    })

    t.is(res.statusCode, 200)
  })
}
