import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { Agent, OpenAICompatibleLlm, Session } from '../src/core/index.ts'
import type { Llm, Message, ModelReply, ToolSpec } from '../src/core/index.ts'
import { stripToolMarkup, ToolMarkupFilter } from '../src/core/agent-loop/index.ts'
import { extractLinksTool } from '../src/core/tools/index.ts'
import { fetchPageTool } from '../examples/fetch-page.ts'
import { withTruncationNotice } from '../src/cli.ts'

class CrawlerScriptedLlm implements Llm {
  readonly calls: string[] = []
  seenMessages: Message[] = []
  private links: string[] = []

  async complete(input: { messages: Message[]; tools: ToolSpec[] }): Promise<ModelReply> {
    this.seenMessages = input.messages
    const toolMessages = input.messages.filter(message => message.role === 'tool')

    if (toolMessages.length === 0) {
      this.calls.push('fetch_page')
      return {
        toolCalls: [{
          id: 'fetch-1',
          name: 'fetch_page',
          arguments: { url: process.env.TEST_PAGE_URL! },
        }],
      }
    }

    if (toolMessages.length === 1) {
      const page = JSON.parse(toolMessages[0].content) as { url: string; text: string }
      this.calls.push('extract_links')
      return {
        toolCalls: [{
          id: 'links-1',
          name: 'extract_links',
          arguments: { html: page.text, baseUrl: page.url },
        }],
      }
    }

    this.links = JSON.parse(toolMessages.at(-1)!.content) as string[]
    this.calls.push('final')
    return { content: `抓取完成，共发现 ${this.links.length} 个链接。` }
  }

  get resultLinks(): string[] {
    return this.links
  }
}

test('Agent 完成抓取、提取链接并写入会话事件', async () => {
  const html = `
    <html><body>
      <a href="/about#team">关于</a>
      <a href="/about">重复链接</a>
      <a href="https://example.com/docs">文档</a>
      <a href="mailto:test@example.com">邮件</a>
    </body></html>`
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(html)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  process.env.TEST_PAGE_URL = `${origin}/page`

  try {
    const llm = new CrawlerScriptedLlm()
    const session = new Session('test-session')
    const agent = new Agent({
      llm,
      tools: [fetchPageTool, extractLinksTool],
      session,
      systemPrompt: '你是一个谨慎的网页爬虫。',
    })

    const output = await agent.run('抓取测试页面并提取链接')

    assert.match(output, /共发现 2 个链接/)
    assert.deepEqual(llm.calls, ['fetch_page', 'extract_links', 'final'])
    assert.deepEqual(llm.resultLinks, [`${origin}/about`, 'https://example.com/docs'])
    assert.equal(llm.seenMessages[0].role, 'system')
    assert.deepEqual(session.history().map(message => message.role), [
      'user', 'assistant', 'tool', 'assistant', 'tool', 'assistant',
    ])

    const events = session.snapshot()
    assert.deepEqual(events.map(event => event.seq), events.map((_event, index) => index + 1))
    assert.deepEqual(events.map(event => event.payload.type), [
      'turn/start', 'message',
      'step/start', 'message', 'tool/start', 'tool/end', 'message', 'step/end',
      'step/start', 'message', 'tool/start', 'tool/end', 'message', 'step/end',
      'step/start', 'message', 'step/end', 'turn/end',
    ])
    assert(events.some(event => event.payload.type === 'turn/end' && event.payload.output === output))
  } finally {
    delete process.env.TEST_PAGE_URL
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('未知工具作为可观察错误返回给模型', async () => {
  let calls = 0
  const llm: Llm = {
    async complete(input) {
      calls++
      if (calls === 1) {
        return { toolCalls: [{ id: 'missing-1', name: 'missing_tool', arguments: {} }] }
      }
      const error = input.messages.at(-1)?.content ?? ''
      return { content: `已看到工具错误：${error}` }
    },
  }
  const agent = new Agent({ llm, tools: [] })

  const output = await agent.run('尝试未知工具')

  assert.match(output, /未知工具：missing_tool/)
  assert(agent.session.snapshot().some(event => event.payload.type === 'tool/error'))
})

test('最后一步移除工具，只生成最终回答', async () => {
  const toolCounts: number[] = []
  let calls = 0
  const echo = {
    name: 'echo', description: '回显', parameters: { type: 'object' as const, properties: {} },
    async execute() { return 'ok' },
  }
  const llm: Llm = {
    async complete(input) {
      calls++
      toolCounts.push(input.tools.length)
      return calls === 1
        ? { toolCalls: [{ id: 'echo-1', name: 'echo', arguments: {} }] }
        : { content: '最终回答' }
    },
  }
  const agent = new Agent({ llm, tools: [echo], maxSteps: 2 })

  assert.equal(await agent.run('先调用工具再收尾'), '最终回答')
  assert.deepEqual(toolCounts, [1, 0])
})

test('最后一步告知模型工具已用尽，并清洗残留的工具调用标记', async () => {
  const systemPrompts: string[] = []
  let calls = 0
  const echo = {
    name: 'echo', description: '回显', parameters: { type: 'object' as const, properties: {} },
    async execute() { return 'ok' },
  }
  const llm: Llm = {
    async complete(input) {
      calls++
      systemPrompts.push(input.messages[0].content)
      return calls === 1
        ? { toolCalls: [{ id: 'echo-1', name: 'echo', arguments: {} }] }
        : { content: '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="web_search">\n<｜｜DSML｜｜ parameter name="query" string="true">x</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>' }
    },
  }
  const agent = new Agent({ llm, tools: [echo], maxSteps: 2, systemPrompt: '系统提示' })

  assert.equal(await agent.run('问'), '(模型只返回了工具调用，未给出最终回答)')
  assert.equal(systemPrompts[0], '系统提示')
  assert.match(systemPrompts[1], /^系统提示\n\n本轮工具调用额度已用尽/)
})

test('最后一步返回工具标记时，额外一次无工具调用恢复成文字回答', async () => {
  let calls = 0
  const markup = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="web_search">\n<｜｜DSML｜｜ parameter name="query" string="true">x</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'
  const llm: Llm = {
    async complete() {
      calls++
      if (calls === 1) return { toolCalls: [{ id: 'echo-1', name: 'echo', arguments: {} }] }
      if (calls === 2) return { content: markup }
      return { content: '没有可确认的原始出处。' }
    },
  }
  const echo = { name: 'echo', description: '回显', parameters: { type: 'object' as const, properties: {} }, async execute() { return 'ok' } }
  const agent = new Agent({ llm, tools: [echo], maxSteps: 2 })
  assert.equal(await agent.run('问'), '没有可确认的原始出处。')
})

test('混在回答里的工具调用标记被移除，正文保留', () => {
  assert.equal(stripToolMarkup('结论如下。\n<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="x">'), '结论如下。')
  assert.equal(stripToolMarkup('<tool_calls>[{"name":"x"}]</tool_calls>\n答案。'), '答案。')
  assert.equal(stripToolMarkup('正常回答。'), '正常回答。')
})

test('单竖线 DSML 标记也会被清除，前后正文保留', () => {
  const markup = [
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="web_fetch">',
    '<｜DSML｜ parameter name="url" string="true">https://example.org</｜DSML｜ parameter>',
    '</｜DSML｜ invoke>',
    '</｜DSML｜ calls>',
  ].join('\n')
  assert.equal(stripToolMarkup(`结论。\n${markup}`), '结论。')
  assert.equal(stripToolMarkup(`结论。\n${markup}\n后续。`), '结论。\n\n后续。')
})

test('流式清洗按字符拆分也不会泄漏工具标记', () => {
  const full = '第一段。\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="x">\n</｜DSML｜ calls>\n第二段。'
  const filter = new ToolMarkupFilter()
  let streamed = ''
  for (const char of full) streamed += filter.push(char)
  streamed += filter.flush()
  assert.equal(streamed, stripToolMarkup(full))
  assert.equal(streamed.includes('DSML'), false)

  const plain = new ToolMarkupFilter()
  assert.equal(plain.push('1 < 2，正常。'), '1 < 2，正常。')
  assert.equal(plain.flush(), '')
})

test('最终回答只有工具标记时补一次无工具回答', async () => {
  let calls = 0
  const llm: Llm = {
    async complete() {
      calls++
      return calls === 1
        ? { content: '<｜DSML｜ calls>\n<｜DSML｜ invoke name="x">\n</｜DSML｜ calls>' }
        : { content: '补出的回答' }
    },
  }
  const agent = new Agent({ llm, tools: [], maxSteps: 2 })

  assert.equal(await agent.run('问'), '补出的回答')
  assert.equal(calls, 2)
})

test('流式回答停在半截标记时，补请求的正文不会被吞掉', async () => {
  const deltas: string[] = []
  let calls = 0
  const llm: Llm = {
    async complete(input) {
      calls++
      if (calls === 1) {
        input.onDelta?.('<｜DSML｜ calls>')
        return { content: '<｜DSML｜ calls>' }
      }
      input.onDelta?.('补出的回答。')
      return { content: '补出的回答。' }
    },
  }
  const agent = new Agent({ llm, tools: [], maxSteps: 2, onDelta: text => deltas.push(text) })

  assert.equal(await agent.run('问'), '补出的回答。')
  assert.equal(deltas.join(''), '补出的回答。')
  assert.equal(deltas.some(text => text.includes('DSML')), false)
})

test('下一轮模型历史清洗残留工具标记，原始会话记录保留', async () => {
  const seen: Message[][] = []
  let calls = 0
  const llm: Llm = {
    async complete(input) {
      seen.push(input.messages)
      calls++
      return {
        content: calls === 1
          ? '第一轮结论。\n<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="web_search">\n<｜｜DSML｜｜ parameter name="query" string="true">x</｜｜DSML｜｜ parameter>'
          : '第二轮回答。',
      }
    },
  }
  const agent = new Agent({ llm, tools: [] })

  assert.equal(await agent.run('第一问'), '第一轮结论。')
  assert.equal(await agent.run('第二问'), '第二轮回答。')
  const assistant = seen[1].find(message => message.role === 'assistant')
  assert.equal(assistant?.content, '第一轮结论。')
  assert.equal(seen[1].some(message => /DSML/.test(message.content)), false)
  const stored = agent.session.snapshot()
    .flatMap(event => event.payload.type === 'message' ? [event.payload.message] : [])
    .find(message => message.role === 'assistant')
  assert.match(stored?.content ?? '', /DSML/)
})

test('工具输出超过上限时被截断', async () => {
  let calls = 0
  const llm: Llm = {
    async complete() {
      calls++
      return calls === 1
        ? { toolCalls: [{ id: 'echo-1', name: 'echo', arguments: {} }] }
        : { content: '完成' }
    },
  }
  const agent = new Agent({
    llm,
    maxToolOutput: 5,
    tools: [{
      name: 'echo',
      description: '返回固定文本',
      parameters: { type: 'object', properties: {} },
      async execute() { return '0123456789' },
    }],
  })

  await agent.run('测试截断')

  const toolMessage = agent.session.history().find(message => message.role === 'tool')
  assert.equal(toolMessage?.content, '01234\n...[工具输出已截断]')
})

test('OpenAI 兼容适配器发送工具定义并解析工具调用', async () => {
  let requestBody: Record<string, unknown> = {}
  let authorization = ''
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    requestBody = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>
    authorization = request.headers.authorization ?? ''
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      choices: [{
        message: {
          content: null,
          tool_calls: [{
            id: 'wire-call-1',
            function: { name: 'fetch_page', arguments: '{"url":"https://example.com"}' },
          }],
        },
      }],
    }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')

  try {
    const llm = new OpenAICompatibleLlm({
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
    })
    const reply = await llm.complete({
      messages: [
        { role: 'user', content: '抓取页面' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'prior-call', name: 'fetch_page', arguments: { url: 'https://old.example' } }],
        },
        { role: 'tool', content: '旧结果', toolCallId: 'prior-call' },
      ],
      tools: [fetchPageTool],
      signal: new AbortController().signal,
    })

    assert.equal(authorization, 'Bearer test-key')
    assert.equal(requestBody.model, 'deepseek-chat')
    assert.deepEqual(reply, {
      content: '',
      toolCalls: [{
        id: 'wire-call-1',
        name: 'fetch_page',
        arguments: { url: 'https://example.com' },
      }],
    })
    const wireMessages = requestBody.messages as Array<Record<string, unknown>>
    assert.equal(wireMessages[1].content, null)
    assert.equal(wireMessages[2].role, 'tool')
    assert.equal(wireMessages[2].tool_call_id, 'prior-call')
    const wireTools = requestBody.tools as Array<{ function: { name: string } }>
    assert.equal(wireTools[0].function.name, 'fetch_page')
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('空正文截断后的追问发送空字符串，不把普通助手消息变成 null', async () => {
  const bodies: Array<{ messages: Array<Record<string, unknown>> }> = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
    response.writeHead(200, { 'content-type': 'application/json' })
    const truncated = bodies.length === 1
    response.end(JSON.stringify({
      choices: [{
        finish_reason: truncated ? 'length' : 'stop',
        message: { content: truncated ? null : '可以继续' },
      }],
    }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1` })
    const agent = new Agent({ llm, tools: [] })
    assert.equal(await agent.run('写长回答'), '(模型未返回文本)')
    assert.equal(await agent.run('继续'), '可以继续')
    const assistant = bodies[1].messages.find(message => message.role === 'assistant')
    assert.deepEqual(assistant, { role: 'assistant', content: '' })
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('模型因长度截断时保留已生成内容并在 turn/end 标记，不调高 token 上限', async () => {
  const bodies: Record<string, unknown>[] = []
  let finishReason = 'length'
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ finish_reason: finishReason, message: { content: '结论见 [WebAIM](https://webaim.org/techniques/' } }] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1` })
    const agent = new Agent({ llm, tools: [] })
    const output = await agent.run('写长回答')
    assert.equal(output, '结论见 [WebAIM](https://webaim.org/techniques/')
    assert.equal(bodies[0].max_tokens, 2500)
    assert.deepEqual(agent.session.snapshot().at(-1)?.payload, { type: 'turn/end', turnId: (agent.session.snapshot().at(-1)?.payload as { turnId: string }).turnId, output, truncated: true })
    assert.match(withTruncationNotice(output, agent.session), /回答未写完/)

    finishReason = 'stop'
    const complete = await agent.run('再写一次')
    const end = agent.session.snapshot().at(-1)?.payload
    assert(end?.type === 'turn/end' && !('truncated' in end))
    assert.equal(withTruncationNotice(complete, agent.session), complete)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('流式输出转发增量并保留工具调用解析', async () => {
  // First call: a streamed text answer; second: streamed tool call chunks; third: plain completion.
  const script: Array<'stream-text' | 'stream-tool' | 'plain'> = ['stream-text', 'stream-tool', 'plain']
  let calls = 0
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const mode = script[calls++] ?? 'plain'
    response.writeHead(200, { 'content-type': mode === 'plain' ? 'application/json' : 'text/event-stream' })
    if (mode === 'stream-text') {
      assert.equal(body.stream, true)
      response.end('data: {"choices":[{"delta":{"content":"第一"}}]}\n\n'
        + 'data: {"choices":[{"delta":{"content":"部分"}}]}\n\n'
        + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
        + 'data: [DONE]\n\n')
    } else if (mode === 'stream-tool') {
      response.end('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"web_search","arguments":"{\\"qu"}}]}}]}\n\n'
        + 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ery\\":\\"深度学习\\"}"}}]}}]}\n\n'
        + 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n'
        + 'data: [DONE]\n\n')
    } else {
      response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '最终回答' } }] }))
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1` })
    const deltas: string[] = []
    const streamed = await llm.complete({
      messages: [{ role: 'user', content: '测试' }],
      tools: [],
      signal: new AbortController().signal,
      onDelta: text => deltas.push(text),
    })
    assert.deepEqual(deltas, ['第一', '部分'])
    assert.equal(streamed.content, '第一部分')
    assert.equal(streamed.finishReason, 'stop')

    // Tool-call streaming: text deltas can be absent; the merged call must parse to real arguments.
    const toolReply = await llm.complete({
      messages: [{ role: 'user', content: '搜索' }],
      tools: [{ name: 'web_search', description: '', parameters: { type: 'object', properties: {} } }],
      signal: new AbortController().signal,
      onDelta: () => {},
    })
    assert.deepEqual(toolReply.toolCalls, [{ id: 'call-1', name: 'web_search', arguments: { query: '深度学习' } }])
    assert.equal(toolReply.finishReason, 'tool_calls')
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('流式断流没有结束标记时报错，不把半截答案当完整回答', async () => {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    JSON.parse(Buffer.concat(chunks).toString())
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    // EOF without finish_reason or [DONE]: a broken answer, not a complete one.
    response.end('data: {"choices":[{"delta":{"content":"半截"}}]}\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1` })
    await assert.rejects(llm.complete({
      messages: [{ role: 'user', content: '测试' }],
      tools: [],
      signal: new AbortController().signal,
      onDelta: () => {},
    }), /流式响应中断/)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('模型请求对临时 5xx 重试一次，鉴权失败和重复失败不重试', async () => {
  let calls = 0
  let mode: 'recover' | 'auth' | 'down' = 'recover'
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    calls++
    if (mode === 'auth') {
      response.writeHead(401, { 'content-type': 'text/plain' })
      response.end('unauthorized')
      return
    }
    if (mode === 'down' || (mode === 'recover' && calls === 1)) {
      response.writeHead(503, { 'content-type': 'text/plain' })
      response.end('busy')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '重试成功' } }] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  const llm = new OpenAICompatibleLlm({ apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1` })
  const input = { messages: [{ role: 'user' as const, content: '测试' }], tools: [], signal: new AbortController().signal }
  try {
    const reply = await llm.complete(input)
    assert.equal(reply.content, '重试成功')
    assert.equal(calls, 2)

    mode = 'auth'
    calls = 0
    await assert.rejects(llm.complete(input), /HTTP 401/)
    assert.equal(calls, 1)

    mode = 'down'
    calls = 0
    await assert.rejects(llm.complete(input), /HTTP 503/)
    assert.equal(calls, 2)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('模型请求超时后重试一次，仍受调用方取消信号约束', async () => {
  let calls = 0
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    calls++
    if (calls === 1) {
      setTimeout(() => {
        if (response.destroyed) return
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '迟到的回答' } }] }))
      }, 250)
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '超时重试成功' } }] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  const llm = new OpenAICompatibleLlm({ apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, timeoutMs: 120 })
  const input = { messages: [{ role: 'user' as const, content: '测试' }], tools: [], signal: new AbortController().signal }
  try {
    const reply = await llm.complete(input)
    assert.equal(reply.content, '超时重试成功')
    assert.equal(calls, 2)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('取消或已开始输出后，中断不再重试', async () => {
  let calls = 0
  let mode: 'break' | 'hang' = 'break'
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    calls++
    if (mode === 'hang') return
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"content":"半截"}}]}\n\n')
    setTimeout(() => response.destroy(), 10)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  const llm = new OpenAICompatibleLlm({ apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1` })
  try {
    const deltas: string[] = []
    await assert.rejects(llm.complete({
      messages: [{ role: 'user', content: '测试' }],
      tools: [],
      signal: new AbortController().signal,
      onDelta: text => deltas.push(text),
    }))
    assert.deepEqual(deltas, ['半截'])
    assert.equal(calls, 1)

    calls = 0
    mode = 'hang'
    const controller = new AbortController()
    const pending = llm.complete({
      messages: [{ role: 'user', content: '测试' }],
      tools: [],
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(new Error('cancelled by user')), 10)
    await assert.rejects(pending, /cancelled by user/)
    assert.equal(calls, 1)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('上游忽略 stream 返回合法 JSON 时走普通解析；异常响应字段被拒绝', async () => {
  const modes = ['plain-json', 'bad-choice', 'bad-toolcalls'] as const
  let call = 0
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    JSON.parse(Buffer.concat(chunks).toString())
    const mode = modes[call++]
    if (mode === 'plain-json') {
      // Gateway answered a stream request with a normal JSON completion.
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '普通 JSON 回答' } }] }))
    } else if (mode === 'bad-choice') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ choices: [] }))
    } else {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'x', tool_calls: 'not-an-array' } }] }))
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  try {
    const llm = new OpenAICompatibleLlm({ apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1` })
    const reply = await llm.complete({
      messages: [{ role: 'user', content: '测试' }],
      tools: [],
      signal: new AbortController().signal,
      onDelta: () => {},
    })
    assert.equal(reply.content, '普通 JSON 回答')
    await assert.rejects(llm.complete({
      messages: [{ role: 'user', content: '测试' }],
      tools: [],
      signal: new AbortController().signal,
    }), /字段无效|缺少/)
    await assert.rejects(llm.complete({
      messages: [{ role: 'user', content: '测试' }],
      tools: [],
      signal: new AbortController().signal,
    }), /字段无效|缺少/)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
