import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { Agent, OpenAICompatibleLlm, Session } from '../src/core/index.ts'
import type { Llm, Message, ModelReply, ToolSpec } from '../src/core/index.ts'
import { extractLinksTool, fetchPageTool } from '../src/core/tools/index.ts'

class CrawlerScriptedLlm implements Llm {
  readonly calls: string[] = []
  seenMessages: Message[] = []
  private links: string[] = []

  async complete(input: { messages: Message[]; tools: ToolSpec[] }): Promise<ModelReply> {
    this.seenMessages = input.messages
    const toolMessages = input.messages.filter((message) => message.role === 'tool')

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

class FixedCallLlm implements Llm {
  private readonly name: string

  constructor(name: string) {
    this.name = name
  }

  async complete(): Promise<ModelReply> {
    return {
      toolCalls: [{ id: `call-${this.name}`, name: this.name, arguments: {} }],
    }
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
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
    assert.deepEqual(session.history().map((message) => message.role), [
      'user', 'assistant', 'tool', 'assistant', 'tool', 'assistant',
    ])

    const events = session.snapshot()
    assert.deepEqual(events.map((event) => event.seq), events.map((_event, index) => index + 1))
    assert.deepEqual(events.map((event) => event.payload.type), [
      'turn/start', 'message',
      'step/start', 'message', 'tool/start', 'tool/end', 'message', 'step/end',
      'step/start', 'message', 'tool/start', 'tool/end', 'message', 'step/end',
      'step/start', 'message', 'step/end', 'turn/end',
    ])
    assert(events.some((event) => event.payload.type === 'turn/end' && event.payload.output === output))
  } finally {
    delete process.env.TEST_PAGE_URL
    await new Promise<void>((resolve) => server.close(() => resolve()))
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
  assert(agent.session.snapshot().some((event) => event.payload.type === 'tool/error'))
})

test('超过最大步骤数时终止并记录 turn/error', async () => {
  const agent = new Agent({ llm: new FixedCallLlm('missing_tool'), tools: [], maxSteps: 1 })

  await assert.rejects(agent.run('循环调用'), /超过最大步骤数 1/)
  const events = agent.session.snapshot()
  assert.equal(events.at(-1)?.payload.type, 'turn/error')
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

  const toolMessage = agent.session.history().find((message) => message.role === 'tool')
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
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
    assert.equal(wireMessages[2].role, 'tool')
    assert.equal(wireMessages[2].tool_call_id, 'prior-call')
    const wireTools = requestBody.tools as Array<{ function: { name: string } }>
    assert.equal(wireTools[0].function.name, 'fetch_page')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
