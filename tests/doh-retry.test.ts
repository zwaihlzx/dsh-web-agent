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
  }
  t.mock.method(dns, 'lookup', async () => network.addresses)
  const request = (
    url: URL,
    options: http.RequestOptions & { autoSelectFamily?: boolean },
    receive: (response: http.IncomingMessage) => void,
  ) => {
    network.requests++
    assert.equal(options.agent, false)
    assert(options.lookup)
    const response = Object.assign(new PassThrough(), { statusCode: network.status, headers: network.headers })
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
  return network
}

function setFakeIp(network: ReturnType<typeof mockNetwork>) {
  network.addresses = [{ address: '198.18.1.2', family: 4 }]
  process.env.DSH_DOH_FALLBACK = '1'
}

function econnreset(): Error {
  const error = new Error('socket hang up') as Error & { cause: { code: string } }
  error.cause = { code: 'ECONNRESET' }
  return error
}

test('DoH 连接瞬断后重试一次成功', async (t) => {
  const network = mockNetwork(t)
  setFakeIp(network)
  t.after(() => { delete process.env.DSH_DOH_FALLBACK })
  let dohCalls = 0
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    dohCalls++
    if (dohCalls <= 2) throw econnreset()
    const type = input.searchParams.get('type')
    return Response.json({ Status: 0, Answer: [type === 'A' ? { type: 1, data: '8.8.8.8' } : { type: 28, data: '2606:4700:4700::1111' }] })
  })
  const page = await readPublicPage('https://fixture.invalid/docs', new AbortController().signal, false)
  assert.equal(page.text, '正文')
  assert.equal(dohCalls, 4, '第一次 2 次失败 + 第二次 2 次成功')
})

test('DoH 连续失败及时退出，不无限重试', async (t) => {
  const network = mockNetwork(t)
  setFakeIp(network)
  t.after(() => { delete process.env.DSH_DOH_FALLBACK })
  let dohCalls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    dohCalls++
    throw econnreset()
  })
  await assert.rejects(readPublicPage('https://fixture.invalid/docs', new AbortController().signal, false), /DNS/)
  assert.equal(dohCalls, 4, '两次 queryPublicDns 各 2 次 fetch，之后不再重试')
})

test('外层取消时不重试', async (t) => {
  const network = mockNetwork(t)
  setFakeIp(network)
  t.after(() => { delete process.env.DSH_DOH_FALLBACK })
  const controller = new AbortController()
  let dohCalls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    dohCalls++
    controller.abort(new Error('外层取消'))
    throw controller.signal.reason
  })
  await assert.rejects(readPublicPage('https://fixture.invalid/docs', controller.signal, false), /外层取消/)
  assert.ok(dohCalls <= 2, '外层取消后不应重试')
})
