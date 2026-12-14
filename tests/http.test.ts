import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { readPublicPage } from '../src/web/http.ts'

function mockNetwork(t: TestContext) {
  const network = {
    addresses: [{ address: '8.8.8.8', family: 4 }],
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' } as http.IncomingHttpHeaders,
    chunks: [Buffer.from('正文')],
    requests: 0,
    responses: [] as PassThrough[],
    signal: undefined as AbortSignal | undefined,
  }
  t.mock.method(dns, 'lookup', async () => network.addresses)
  const request = (
    url: URL,
    options: http.RequestOptions & { autoSelectFamily?: boolean },
    receive: (response: http.IncomingMessage) => void,
  ) => {
    network.requests++
    network.signal = options.signal
    assert.equal(url.hostname, 'fixture.invalid')
    assert.equal(options.agent, false)
    assert.equal(options.autoSelectFamily, false)
    assert(options.lookup)
    options.lookup('fixture.invalid', { all: false }, (error, address, family) => {
      assert.equal(error, null)
      assert.equal(address, '8.8.8.8')
      assert.equal(family, 4)
    })
    const response = Object.assign(new PassThrough(), { statusCode: network.status, headers: network.headers })
    network.responses.push(response)
    return Object.assign(new EventEmitter(), {
      end() {
        queueMicrotask(() => {
          receive(response as unknown as http.IncomingMessage)
          for (const chunk of network.chunks) response.write(chunk)
          response.end()
        })
      },
    })
  }
  t.mock.method(http, 'request', request)
  t.mock.method(https, 'request', request)
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return network
}

test('公网传输：HTTP/HTTPS 固定到校验后的 DNS 地址，转发取消信号并读取正文', async (t) => {
  const network = mockNetwork(t)
  network.addresses = [{ address: '2606:4700:4700::1111', family: 6 }, { address: '8.8.8.8', family: 4 }]
  const controller = new AbortController()
  for (const protocol of ['http:', 'https:']) {
    const url = `${protocol}//fixture.invalid/docs`
    const page = await readPublicPage(url, controller.signal)
    assert.deepEqual(page, { url, status: 200, contentType: 'text/plain; charset=utf-8', text: '正文' })
    assert.equal(network.signal, controller.signal)
  }
  assert.equal(network.requests, 2)
})

test('公网传输：DNS 没有地址或混入私网地址时，在发请求前拒绝', async (t) => {
  const network = mockNetwork(t)
  for (const addresses of [[], [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]]) {
    network.addresses = addresses
    await assert.rejects(readPublicPage('https://fixture.invalid/', new AbortController().signal), /DNS/)
  }
  assert.equal(network.requests, 0)
})

test('公网传输：可选 HTTPS DNS 只回退代理地址，仍拒绝非公网结果', async (t) => {
  const network = mockNetwork(t)
  const previous = process.env.DSH_DOH_FALLBACK
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_DOH_FALLBACK
    else process.env.DSH_DOH_FALLBACK = previous
  })
  delete process.env.DSH_DOH_FALLBACK
  const queries: string[] = []
  let ipv6 = '2606:4700:4700::1111'
  t.mock.method(globalThis, 'fetch', async (input: URL, options: RequestInit) => {
    assert.equal(input.origin, 'https://1.1.1.1')
    assert.equal(input.searchParams.get('name'), 'fixture.invalid')
    assert.equal(options.redirect, 'error')
    const type = input.searchParams.get('type')!
    queries.push(type)
    return Response.json({
      Status: 0,
      Answer: [{ type: 5, data: 'alias.fixture.invalid.' },
        type === 'A' ? { type: 1, data: '8.8.8.8' } : { type: 28, data: ipv6 }],
    })
  })

  const url = 'https://fixture.invalid/docs'
  const signal = new AbortController().signal
  network.addresses = [{ address: '198.18.1.2', family: 4 }]
  await assert.rejects(readPublicPage(url, signal, false), /DNS/)
  assert.deepEqual(queries, [])

  process.env.DSH_DOH_FALLBACK = '1'
  assert.equal((await readPublicPage(url, signal, false)).text, '正文')
  assert.deepEqual(queries.sort(), ['A', 'AAAA'])
  assert.equal(network.requests, 1)
  ipv6 = '::1'
  await assert.rejects(readPublicPage(url, signal, false), /DNS/)
  assert.equal(network.requests, 1)

  network.addresses.push({ address: '127.0.0.1', family: 4 })
  await assert.rejects(readPublicPage(url, signal, false), /DNS/)
  assert.equal(queries.length, 4)
  assert.equal(network.requests, 1)
})

test('公网传输：声明超大或实际流式读取超过 8 MB 时停止', async (t) => {
  const network = mockNetwork(t)
  network.headers['content-length'] = '8000001'
  await assert.rejects(readPublicPage('https://fixture.invalid/', new AbortController().signal), /8 MB/)
  assert.equal(network.responses[0].destroyed, true)

  delete network.headers['content-length']
  network.chunks = [Buffer.alloc(4_000_000), Buffer.alloc(4_000_001)]
  await assert.rejects(readPublicPage('https://fixture.invalid/', new AbortController().signal), /8 MB/)
  assert.equal(network.responses[1].destroyed, true)
})

test('公网传输：重定向只返回目标，私网目标被拒绝，不自动发起下一次请求', async (t) => {
  const network = mockNetwork(t)
  network.status = 302
  network.headers.location = '/next'
  const page = await readPublicPage('https://fixture.invalid/docs', new AbortController().signal)
  assert.equal(page.url, 'https://fixture.invalid/next')
  assert.equal(page.status, 302)
  assert.equal(page.text, '')
  assert.equal(network.requests, 1)

  network.headers.location = 'http://127.0.0.1/private'
  await assert.rejects(readPublicPage('https://fixture.invalid/docs', new AbortController().signal),
    (error: Error & { code?: string }) => error.code === 'redirect_blocked' && /禁止抓取/.test(error.message))
  assert.equal(network.requests, 2)
})

test('公网传输：Content-Encoding 在文本解码前正确处理 gzip、Brotli 和 deflate', async (t) => {
  const network = mockNetwork(t)
  const source = Buffer.from('压缩后的独立正文。', 'utf8')
  for (const [encoding, bytes] of [
    ['gzip', gzipSync(source)], ['br', brotliCompressSync(source)], ['deflate', deflateSync(source)],
  ] as const) {
    network.headers['content-encoding'] = encoding
    network.chunks = [bytes]
    const page = await readPublicPage('https://fixture.invalid/docs', new AbortController().signal)
    assert.equal(page.text, source.toString('utf8'), encoding)
  }
})

test('公网传输：压缩 PDF 解压后保留文档字节，错误压缩与解压超限明确失败', async (t) => {
  const network = mockNetwork(t)
  const pdf = Buffer.from('%PDF-1.4\n独立合成 PDF 字节')
  network.headers = { 'content-type': 'application/pdf', 'content-encoding': 'gzip' }
  network.chunks = [gzipSync(pdf)]
  const document = await readPublicPage('https://fixture.invalid/document', new AbortController().signal)
  assert.deepEqual(document.pdf, pdf)
  assert.equal(document.text, '')

  network.chunks = [Buffer.from('not-gzip')]
  await assert.rejects(readPublicPage('https://fixture.invalid/bad', new AbortController().signal),
    (error: Error & { code?: string }) => error.code === 'decompression_failed')

  network.chunks = [gzipSync(Buffer.alloc(8_000_001, 97))]
  await assert.rejects(readPublicPage('https://fixture.invalid/large', new AbortController().signal),
    (error: Error & { code?: string }) => error.code === 'page_too_large')
  assert.equal(network.responses.at(-1)!.destroyed, true)
})

test('公网传输：BOM 和 HTML meta charset 在正文解码时生效', async (t) => {
  const network = mockNetwork(t)
  network.headers = { 'content-type': 'text/html' }
  network.chunks = [Buffer.concat([
    Buffer.from('<html><head><meta charset="gbk"></head><body>', 'ascii'),
    Buffer.from('d6d0cec4cdf8d2b3', 'hex'),
    Buffer.from('</body></html>'),
  ])]
  const page = await readPublicPage('https://fixture.invalid/docs', new AbortController().signal)
  assert.match(page.text, /中文网页/)
})

test('公网传输：阶段诊断记录实测耗时，不把未发生的 TLS 伪造成零', async (t) => {
  const network = mockNetwork(t)
  network.headers['content-encoding'] = 'gzip'
  network.chunks = [gzipSync(Buffer.from('阶段诊断'))]
  const events: { stage: string; phase: string; durationMs?: number }[] = []
  await readPublicPage('https://fixture.invalid/docs', new AbortController().signal, false, event => events.push(event))
  const completed = events.filter(event => event.phase === 'end').map(event => event.stage)
  for (const stage of ['dns', 'response', 'download', 'decompress', 'decode', 'complete']) {
    assert.ok(completed.includes(stage), stage)
  }
  assert.equal(completed.includes('tls'), false)
  for (const event of events.filter(event => event.phase === 'end')) assert.equal(typeof event.durationMs, 'number')
})

test('公网传输：等待 DNS 时也能取消', { timeout: 1000 }, async (t) => {
  t.mock.method(dns, 'lookup', () => new Promise<never>(() => {}))
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  const controller = new AbortController()
  const reason = new Error('取消 DNS 等待')
  const pending = readPublicPage('https://fixture.invalid/', controller.signal)
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
})

test('本机 HTTP：真实 socket 解压、记录连接阶段，下载中取消会关闭响应资源', { timeout: 2000 }, async (t) => {
  const previous = process.env.DSH_ALLOW_LOOPBACK
  process.env.DSH_ALLOW_LOOPBACK = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_ALLOW_LOOPBACK
    else process.env.DSH_ALLOW_LOOPBACK = previous
  })
  let notifyClosed!: () => void
  const slowClosed = new Promise<void>((resolve) => { notifyClosed = resolve })
  let notifyStarted!: () => void
  const slowStarted = new Promise<void>((resolve) => { notifyStarted = resolve })
  const server = http.createServer((request, response) => {
    if (request.url === '/gzip') {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'gzip' })
      response.end(gzipSync(Buffer.from('本机压缩正文')))
      return
    }
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    response.on('close', () => notifyClosed())
    response.write('尚未结束')
    notifyStarted()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  const events: { stage: string; phase: string }[] = []
  const page = await readPublicPage(origin + '/gzip', new AbortController().signal, false, event => events.push(event))
  assert.equal(page.text, '本机压缩正文')
  assert.ok(events.some(event => event.stage === 'connect' && event.phase === 'end'))

  const controller = new AbortController()
  const reason = new Error('取消本机下载')
  const pending = readPublicPage(origin + '/slow', controller.signal)
  await slowStarted
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  await slowClosed
})
