import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import test from 'node:test'
import { Agent, OpenAICompatibleLlm, UsageCollector, withUsageCollector } from '../src/core/index.ts'
import type { Llm, ModelReply } from '../src/core/types.ts'
import { createBenchReview } from '../src/bench-review.ts'
import { createWebTools } from '../src/web/tools.ts'

const signal = () => new AbortController().signal

async function startServer(handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
  const server = createServer((request, response) => {
    void Promise.resolve(handler(request, response)).catch(() => {})
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  return {
    port: address.port,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>
}

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function completion(content: string, usage?: unknown) {
  return { choices: [{ message: { content }, finish_reason: 'stop' }], ...(usage !== undefined ? { usage } : {}) }
}

const usage100 = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }

test('非流式正常 usage 被解析并记录到任务 collector', async () => {
  const server = await startServer(async (request, response) => {
    assert.equal((await readBody(request)).stream, false)
    json(response, completion('你好', usage100))
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const collector = new UsageCollector()
    const reply = await withUsageCollector(collector, () =>
      llm.complete({ messages: [{ role: 'user', content: '你好' }], tools: [], signal: signal() }))
    assert.deepEqual(reply.usage, { promptTokens: 100, completionTokens: 50, totalTokens: 150 })
    const summary = collector.summary()
    assert.equal(summary.logicalCalls, 1)
    assert.equal(summary.httpRequests, 1)
    assert.equal(summary.usageAvailableCalls, 1)
    assert.equal(summary.usageUnavailableCalls, 0)
    assert.deepEqual(summary.knownTokens, { prompt: 100, completion: 50, total: 150, cachedPrompt: 0, reasoning: 0 })
    assert.equal(summary.maxPromptTokens, 100)
    assert.equal(summary.chars.user, '你好'.length)
  } finally {
    await server.close()
  }
})

test('流式 usage 出现在 choices 为空的独立块时被解析', async () => {
  const server = await startServer(async (request, response) => {
    await readBody(request)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: {"choices":[{"delta":{"content":"第一"}}]}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n' +
      'data: [DONE]\n\n')
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const collector = new UsageCollector()
    const deltas: string[] = []
    const reply = await withUsageCollector(collector, () =>
      llm.complete({ messages: [{ role: 'user', content: 'x' }], tools: [], signal: signal(), onDelta: text => deltas.push(text) }))
    assert.equal(deltas.join(''), '第一')
    assert.deepEqual(reply.usage, { promptTokens: 10, completionTokens: 5, totalTokens: 15 })
    assert.equal(collector.summary().usageAvailableCalls, 1)
  } finally {
    await server.close()
  }
})

test('流式无 usage 块时标记 unavailable，不影响回答', async () => {
  const server = await startServer(async (request, response) => {
    await readBody(request)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: {"choices":[{"delta":{"content":"答案"}}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n')
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const collector = new UsageCollector()
    const reply = await withUsageCollector(collector, () =>
      llm.complete({ messages: [{ role: 'user', content: 'x' }], tools: [], signal: signal(), onDelta: () => {} }))
    assert.equal(reply.content, '答案')
    assert.equal(reply.usage, undefined)
    assert.equal(collector.summary().usageUnavailableCalls, 1)
    assert.deepEqual(collector.summary().knownTokens, { prompt: 0, completion: 0, total: 0, cachedPrompt: 0, reasoning: 0 })
  } finally {
    await server.close()
  }
})

test('模型未返回 usage 或 usage 字段异常时都不崩溃、不推测', async () => {
  const cases = [
    { usage: undefined, expect: undefined },
    { usage: 'abc', expect: undefined },
    { usage: { foo: 1 }, expect: undefined },
    { usage: { total_tokens: 150 }, expect: { totalTokens: 150 } },
    { usage: { prompt_tokens: 'nope', completion_tokens: 5 }, expect: { completionTokens: 5 } },
  ]
  for (const item of cases) {
    const server = await startServer(async (request, response) => {
      await readBody(request)
      json(response, completion('答', item.usage))
    })
    try {
      const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
      const reply = await llm.complete({ messages: [{ role: 'user', content: 'x' }], tools: [], signal: signal() })
      assert.deepEqual(reply.usage, item.expect)
      assert.equal(reply.content, '答')
    } finally {
      await server.close()
    }
  }
})

test('空回答重试被记录为独立逻辑调用并标注 kind=answer_retry', async () => {
  let calls = 0
  const server = await startServer(async (request, response) => {
    await readBody(request)
    calls++
    json(response, completion(calls === 1 ? '' : '补出的回答', usage100))
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const collector = new UsageCollector()
    const agent = new Agent({ llm, tools: [] })
    const answer = await withUsageCollector(collector, () => agent.run('问题', signal()))
    assert.equal(answer, '补出的回答')
    const records = collector.calls()
    assert.equal(records.length, 2)
    assert.equal(records[0].kind, undefined)
    assert.equal(records[0].step, 1)
    assert.equal(records[1].kind, 'answer_retry')
    assert.equal(records[1].step, 1)
    assert.equal(collector.summary().logicalCalls, 2)
    assert.equal(collector.summary().knownTokens.total, 300)
  } finally {
    await server.close()
  }
})

test('网络重试：一次逻辑调用含两次 HTTP 请求，usage 取成功的那次', async () => {
  let calls = 0
  const server = await startServer(async (request, response) => {
    await readBody(request)
    calls++
    if (calls === 1) { response.writeHead(503, { 'content-type': 'application/json' }); response.end('{}'); return }
    json(response, completion('好', usage100))
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const collector = new UsageCollector()
    const reply = await withUsageCollector(collector, () =>
      llm.complete({ messages: [{ role: 'user', content: 'x' }], tools: [], signal: signal() }))
    assert.equal(reply.content, '好')
    const summary = collector.summary()
    assert.equal(summary.logicalCalls, 1)
    assert.equal(summary.httpRequests, 2)
    assert.equal(summary.succeededCalls, 1)
    assert.equal(collector.calls()[0].attempts, 2)
    assert.equal(summary.knownTokens.total, 150)
  } finally {
    await server.close()
  }
})

test('第一次请求超时、第二次成功的统计准确性', async () => {
  let calls = 0
  const server = await startServer(async (request, response) => {
    await readBody(request)
    calls++
    if (calls === 1) {
      // 挂起不响应，让客户端在 timeoutMs 后超时。
      await new Promise(resolve => setTimeout(resolve, 300))
      return
    }
    json(response, completion('及时', usage100))
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1`, timeoutMs: 80 })
    const collector = new UsageCollector()
    const reply = await withUsageCollector(collector, () =>
      llm.complete({ messages: [{ role: 'user', content: 'x' }], tools: [], signal: signal() }))
    assert.equal(reply.content, '及时')
    assert.equal(collector.summary().httpRequests, 2)
    assert.equal(collector.summary().logicalCalls, 1)
    assert.equal(collector.calls()[0].attempts, 2)
  } finally {
    await server.close()
  }
})

test('所有请求均失败时计为 failed 且 usage 未知', async () => {
  const server = await startServer(async (request, response) => {
    await readBody(request)
    response.writeHead(503, { 'content-type': 'application/json' })
    response.end('{}')
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const collector = new UsageCollector()
    await assert.rejects(withUsageCollector(collector, () =>
      llm.complete({ messages: [{ role: 'user', content: 'x' }], tools: [], signal: signal() })))
    const summary = collector.summary()
    assert.equal(summary.logicalCalls, 1)
    assert.equal(summary.httpRequests, 2)
    assert.equal(summary.failedCalls, 1)
    assert.equal(summary.succeededCalls, 0)
    assert.equal(summary.usageUnavailableCalls, 1)
    assert.equal(summary.maxPromptTokens, null)
  } finally {
    await server.close()
  }
})

test('同一个 LLM 实例连续执行多个任务，统计互相独立', async () => {
  const server = await startServer(async (request, response) => {
    const body = await readBody(request)
    const content = (body.messages as Array<{ content: string }>)[0].content
    json(response, completion(content, { total_tokens: content.length * 10 }))
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const one = new UsageCollector()
    const two = new UsageCollector()
    await withUsageCollector(one, () => llm.complete({ messages: [{ role: 'user', content: 'aa' }], tools: [], signal: signal() }))
    await withUsageCollector(two, () => llm.complete({ messages: [{ role: 'user', content: 'bbbb' }], tools: [], signal: signal() }))
    assert.equal(one.summary().logicalCalls, 1)
    assert.equal(one.summary().knownTokens.total, 20)
    assert.equal(two.summary().logicalCalls, 1)
    assert.equal(two.summary().knownTokens.total, 40)
  } finally {
    await server.close()
  }
})

test('同一个 LLM 实例并发执行两个任务，记录不互相混入', async () => {
  const server = await startServer(async (request, response) => {
    const body = await readBody(request)
    const content = (body.messages as Array<{ content: string }>)[0].content
    json(response, completion(content, { total_tokens: content.length * 10 }))
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const one = new UsageCollector()
    const two = new UsageCollector()
    await Promise.all([
      withUsageCollector(one, () => llm.complete({ messages: [{ role: 'user', content: 'aa' }], tools: [], signal: signal() })),
      withUsageCollector(two, () => llm.complete({ messages: [{ role: 'user', content: 'bbbb' }], tools: [], signal: signal() })),
    ])
    assert.equal(one.summary().logicalCalls, 1)
    assert.equal(one.summary().knownTokens.total, 20)
    assert.equal(two.summary().logicalCalls, 1)
    assert.equal(two.summary().knownTokens.total, 40)
  } finally {
    await server.close()
  }
})

test('部分 usage 缺失时覆盖率与已知累计 Token 准确', async () => {
  const replies = [
    completion('一', { total_tokens: 100, prompt_tokens: 70, completion_tokens: 30 }),
    completion('二'),
    completion('三', { total_tokens: 300 }),
  ]
  const server = await startServer(async (request, response) => {
    await readBody(request)
    json(response, replies.shift())
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const collector = new UsageCollector()
    for (let i = 0; i < 3; i++) {
      await withUsageCollector(collector, () =>
        llm.complete({ messages: [{ role: 'user', content: 'x' }], tools: [], signal: signal() }))
    }
    const summary = collector.summary()
    assert.equal(summary.usageAvailableCalls, 2)
    assert.equal(summary.usageUnavailableCalls, 1)
    assert.equal(summary.knownTokens.total, 400)
    assert.equal(summary.knownTokens.prompt, 70)
    assert.equal(summary.knownTokens.completion, 30)
    assert.equal(summary.maxPromptTokens, 70)
  } finally {
    await server.close()
  }
})

test('任务正常完成、失败、中断后的记录生命周期', async () => {
  const server = await startServer(async (request, response) => {
    await readBody(request)
    json(response, completion('答', usage100))
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    // 正常完成：collector 在任务作用域内可读。
    const done = new UsageCollector()
    await withUsageCollector(done, () => llm.complete({ messages: [{ role: 'user', content: 'x' }], tools: [], signal: signal() }))
    assert.equal(done.summary().succeededCalls, 1)
    // 中断：中止信号让调用失败，记录仍完整。
    const aborted = new UsageCollector()
    const controller = new AbortController()
    const pending = withUsageCollector(aborted, () =>
      llm.complete({ messages: [{ role: 'user', content: 'x' }], tools: [], signal: controller.signal }))
    controller.abort(new Error('取消'))
    await assert.rejects(pending)
    assert.equal(aborted.summary().logicalCalls, 1)
    // 下一任务不残留历史。
    const fresh = new UsageCollector()
    await withUsageCollector(fresh, () => llm.complete({ messages: [{ role: 'user', content: 'x' }], tools: [], signal: signal() }))
    assert.equal(fresh.summary().logicalCalls, 1)
  } finally {
    await server.close()
  }
})

test('多步骤任务累计统计：每步一次逻辑调用', async () => {
  let calls = 0
  const server = await startServer(async (request, response) => {
    await readBody(request)
    calls++
    if (calls === 1) {
      json(response, { choices: [{ message: { tool_calls: [{ id: 'c1', function: { name: 'web_search', arguments: '{"query":"x"}' } }] } }], usage: usage100 })
    } else {
      json(response, completion('答', usage100))
    }
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const tools = createWebTools({ apiKey: 'tavily-fixture' }).map(tool => ({
      ...tool,
      async execute() { return JSON.stringify({ results: [] }) },
    }))
    const collector = new UsageCollector()
    const agent = new Agent({ llm, tools, maxSteps: 2 })
    await withUsageCollector(collector, () => agent.run('问题', signal()))
    const summary = collector.summary()
    assert.equal(summary.logicalCalls, 2)
    assert.equal(summary.knownTokens.total, 300)
    assert.ok(collector.calls().every(record => record.step !== undefined))
  } finally {
    await server.close()
  }
})

test('Bench 复核产生的调用被统一采集，token 不重复累计', async () => {
  const question = '请核实实际搭载的精确旅客人数。'
  const replies: unknown[] = [
    completion('近 130 名，精确数值待核实。', { total_tokens: 100 }),
    { choices: [{ message: { tool_calls: [{ id: 'c1', function: { name: 'web_fetch', arguments: '{"url":"https://example.com/o"}' } }] } }], usage: { total_tokens: 200 } },
    completion('实际搭载 128 名旅客。', { total_tokens: 300 }),
  ]
  const server = await startServer(async (request, response) => {
    await readBody(request)
    json(response, replies.shift())
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const model = createBenchReview(llm, question, { search: 4, read: 1 }, performance.now() + 120_000)
    const tools = createWebTools({ apiKey: 'tavily-fixture' }).map(tool => ({
      ...tool,
      async execute() { return JSON.stringify({ text: '实际搭载 128 名旅客。' }) },
    }))
    const collector = new UsageCollector()
    const agent = new Agent({ llm: model, tools })
    const answer = await withUsageCollector(collector, () => agent.run(question, signal()))
    assert.equal(answer, '实际搭载 128 名旅客。')
    const records = collector.calls()
    assert.equal(records.length, 3)
    assert.deepEqual(records.map(record => record.kind), ['bench_draft', 'bench_review', 'bench_revised'])
    assert.equal(collector.summary().knownTokens.total, 600)
  } finally {
    await server.close()
  }
})

test('统计记录只含数字，不泄露消息内容', async () => {
  const server = await startServer(async (request, response) => {
    await readBody(request)
    json(response, completion('答', usage100))
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const collector = new UsageCollector()
    const secret = '绝对不能出现的秘密内容'
    await withUsageCollector(collector, () =>
      llm.complete({ messages: [{ role: 'user', content: secret }], tools: [], signal: signal() }))
    const serialized = JSON.stringify({ summary: collector.summary(), calls: collector.calls() })
    assert.ok(!serialized.includes(secret))
  } finally {
    await server.close()
  }
})

test('统计逻辑不改变模型收到的请求内容与工具调用', async () => {
  let body: Record<string, unknown> | undefined
  const server = await startServer(async (request, response) => {
    body = await readBody(request)
    json(response, completion('答', usage100))
  })
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'k', baseUrl: `http://127.0.0.1:${server.port}/v1` })
    const collector = new UsageCollector()
    await withUsageCollector(collector, () =>
      llm.complete({ messages: [{ role: 'user', content: '你好' }], tools: [], signal: signal() }))
    assert.ok(body)
    assert.equal(body.stream, false)
    assert.equal('stream_options' in body, false)
    assert.equal((body.messages as Array<{ content: string }>)[0].content, '你好')
  } finally {
    await server.close()
  }
})
