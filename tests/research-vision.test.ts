import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { createOpenAiVision, compileMockVision } from '../src/research/vision.ts'

test('正常响应解析出观察文本，且图像以 data URL 发送', async () => {
  let sentBody = ''
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    sentBody = String(init?.body)
    return new Response(JSON.stringify({ choices: [{ message: { content: '图中日期是 2026-12-31' } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch
  const client = createOpenAiVision({ apiKey: 'k', baseUrl: 'https://gw.example/v1', model: 'm', fetchImpl })
  const result = await client.observe(Buffer.from([1, 2, 3]), 'image/png', '日期是多少', new AbortController().signal)
  assert.equal(result.text, '图中日期是 2026-12-31')
  assert.equal(result.error, undefined)
  const body = JSON.parse(sentBody) as { messages: { content: { type: string; image_url?: { url: string } }[] }[]; model: string }
  assert.equal(body.model, 'm')
  const image = body.messages[0].content.find(c => c.type === 'image_url')
  assert.ok(image?.image_url?.url.startsWith('data:image/png;base64,'))
})

test('HTTP 错误返回 error 而不是抛出', async () => {
  const fetchImpl = (async () => new Response('nope', { status: 429 })) as typeof fetch
  const client = createOpenAiVision({ apiKey: 'k', baseUrl: 'https://gw.example/v1', model: 'm', fetchImpl })
  const result = await client.observe(Buffer.from([1]), 'image/png', 'q', new AbortController().signal)
  assert.equal(result.text, '')
  assert.match(result.error ?? '', /HTTP 429/)
})

test('超时返回带超时说明的 error', async () => {
  const never = new Promise<Response>(() => {})
  const fetchImpl = (async () => await never) as typeof fetch
  const client = createOpenAiVision({ apiKey: 'k', baseUrl: 'https://gw.example/v1', model: 'm', fetchImpl, timeoutMs: 50 })
  const result = await client.observe(Buffer.from([1]), 'image/png', 'q', new AbortController().signal)
  assert.match(result.error ?? '', /超时/)
})

test('取消信号以原 reason 抛出', async () => {
  const never = new Promise<Response>(() => {})
  const fetchImpl = (async () => await never) as typeof fetch
  const client = createOpenAiVision({ apiKey: 'k', baseUrl: 'https://gw.example/v1', model: 'm', fetchImpl })
  const controller = new AbortController()
  controller.abort(new Error('任务已取消'))
  await assert.rejects(
    client.observe(Buffer.from([1]), 'image/png', 'q', controller.signal),
    (error: unknown) => error instanceof Error && error.message === '任务已取消',
  )
})

test('畸形响应返回 error', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ choices: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch
  const client = createOpenAiVision({ apiKey: 'k', baseUrl: 'https://gw.example/v1', model: 'm', fetchImpl })
  const result = await client.observe(Buffer.from([1]), 'image/png', 'q', new AbortController().signal)
  assert.match(result.error ?? '', /choices/)
})

test('模拟视觉按 sha256 命中返回预设观察，未命中返回无法辨认', async () => {
  const bytes = Buffer.from('poster-bytes')
  const sha = createHash('sha256').update(bytes).digest('hex')
  const client = compileMockVision([{ sha256: sha, observation: '海报显示截止日期 2026-12-31。' }])
  const hit = await client.observe(bytes, 'image/png', 'q', new AbortController().signal)
  assert.equal(hit.text, '海报显示截止日期 2026-12-31。')
  assert.equal(hit.model, 'mock-vision')
  const miss = await client.observe(Buffer.from('other'), 'image/png', 'q', new AbortController().signal)
  assert.equal(miss.model, 'mock-vision')
  assert.match(miss.text, /无法辨认/)
  assert.equal(miss.error, '未收录')
})
