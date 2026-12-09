import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { ServerResponse } from 'node:http'
import test from 'node:test'
import { fetchPageTool } from '../examples/fetch-page.ts'

const maxBytes = 1_000_000

async function start(
  respond: (response: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_request, response) => {
    response.on('error', () => {}) // 客户端提前取消时容忍服务端写失败
    respond(response)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address !== 'object') throw new Error('本地服务器启动失败')
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

const run = (url: string) => fetchPageTool.execute({ url }, { signal: new AbortController().signal })

test('无长度头时按实际字节流式读取，超限取消并返回 truncated', async () => {
  const { url, close } = await start((response) => {
    // 不设 content-length → chunked，客户端只能按实际字节判断。
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    response.write(Buffer.alloc(maxBytes, 0x61))
    response.end(Buffer.alloc(100, 0x62))
  })
  try {
    const output = JSON.parse(await run(url)) as { truncated: boolean; text: string }
    assert.equal(output.truncated, true)
    assert.equal(output.text.length, maxBytes)
    assert.equal(output.text[0], 'a')
  } finally {
    await close()
  }
})

test('无长度头恰好达到上限不视为截断', async () => {
  const { url, close } = await start((response) => {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    response.end(Buffer.alloc(maxBytes, 0x61))
  })
  try {
    const output = JSON.parse(await run(url)) as { truncated: boolean; text: string }
    assert.equal(output.truncated, false)
    assert.equal(output.text.length, maxBytes)
  } finally {
    await close()
  }
})

test('有效 Content-Length 超限时请求体一步不读直接拒绝', async () => {
  const { url, close } = await start((response) => {
    response.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(maxBytes + 1) })
    response.end('short') // 客户端读 header 后即拒绝，此写失败已容错
  })
  try {
    await assert.rejects(run(url), /超过大小限制：1000001 bytes/)
  } finally {
    await close()
  }
})
