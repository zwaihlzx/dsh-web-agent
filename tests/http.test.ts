import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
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
