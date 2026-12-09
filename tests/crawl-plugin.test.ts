import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crawlPlugin, crawlTaskToolResult } from '../src/web/crawl/plugin.ts'
import { CrawlLog, createCrawlTask } from '../src/web/crawl/store.ts'

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-crawl-plugin-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

const context = () => ({ signal: new AbortController().signal })

function seedTask(directory: string): string {
  const scope = { entry: 'https://example.com/news/', includePrefixes: ['/news/'], excludePrefixes: [] }
  const budget = { maxPages: 5, maxDurationMs: 60_000, requestDelayMs: 1 }
  const task = createCrawlTask(directory, { type: 'task/start', entry: scope.entry, scope, budget })
  const log = new CrawlLog(task)
  log.append({ type: 'page/result', url: 'https://example.com/news/1', record: {
    url: 'https://example.com/news/1', foundFrom: scope.entry, status: 'fetched',
    content: {
      title: '文章一', text: '正文'.repeat(300), section: '通知公告',
      publishedAt: '2026-11-20T08:00:00.000Z', tables: [], attachments: ['https://example.com/f.pdf'],
    },
    fetchedAt: '2026-11-26T08:00:00.000Z',
  } })
  log.append({ type: 'page/result', url: 'https://example.com/news/2', record: {
    url: 'https://example.com/news/2', status: 'skipped', reason: 'js_required',
  } })
  log.append({ type: 'page/result', url: 'https://example.com/news/3', record: {
    url: 'https://example.com/news/3', status: 'failed', code: 'read_timeout', error: '读取超时',
  } })
  log.append({ type: 'task/end', reason: 'completed', summary: { discovered: 3, fetched: 1, skipped: 1, failed: 1 } })
  return task.id
}

test('crawl_query 返回四态汇总、正文截断、附件与失败原因', (t) => {
  const directory = temporaryDirectory(t)
  const id = seedTask(directory)
  const result = crawlTaskToolResult(id, directory)
  assert.match(result, /已抓 1 · 跳过 1 · 失败 1/)
  assert.match(result, /文章一/)
  assert.match(result, /URL:https:\/\/example\.com\/news\/1/)
  assert.match(result, /栏目：通知公告 · 日期：2026-11-20/)
  assert.match(result, /已截断/)
  assert.match(result, /附件：https:\/\/example\.com\/f\.pdf/)
  assert.match(result, /\[js_required\] https:\/\/example\.com\/news\/2/)
  assert.match(result, /\[read_timeout\] https:\/\/example\.com\/news\/3:读取超时/)
})

test('crawl_query 引用实际读取地址，不跟随 canonical', (t) => {
  const directory = temporaryDirectory(t)
  const scope = { entry: 'https://example.com/news/', includePrefixes: ['/news/'], excludePrefixes: [] }
  const budget = { maxPages: 5, maxDurationMs: 60_000, requestDelayMs: 1 }
  const task = createCrawlTask(directory, { type: 'task/start', entry: scope.entry, scope, budget })
  const log = new CrawlLog(task)
  const copy = 'https://example.com/news/copy'
  const real = 'https://example.com/news/real'
  log.append({
    type: 'page/result', url: copy, record: {
      url: copy, canonicalUrl: real, status: 'fetched',
      content: { title: '副本', text: '正文'.repeat(300), section: '通知公告', tables: [], attachments: [] },
      fetchedAt: '2026-11-26T00:00:00.000Z',
    },
  })
  log.append({ type: 'task/end', reason: 'completed', summary: { discovered: 1, fetched: 1, skipped: 0, failed: 0 } })

  const structured = JSON.parse(crawlTaskToolResult(task.id, directory, true)) as { sources: { url: string }[] }
  assert.equal(structured.sources[0].url, copy)
  assert.ok(!structured.sources.some(source => source.url === real))
  const text = crawlTaskToolResult(task.id, directory)
  assert.ok(text.includes(`URL:${copy}`))
  assert.ok(!text.includes(`URL:${real}`))
})

test('不存在的任务返回可读错误；参数校验拒绝非法 ID', async (t) => {
  const directory = temporaryDirectory(t)
  assert.match(crawlTaskToolResult('no-such-task', directory), /Error: 抓取任务不存在/)
  // plugin 工具侧的参数校验
  const plugin = crawlPlugin({ directory })
  type RegisteredTool = {
    name: string
    execute: (args: Record<string, unknown>, context: { signal: AbortSignal }) => Promise<string>
  }
  const registrations: RegisteredTool[] = []
  plugin.apply({
    registerTool: (tool) => { registrations.push(tool); return () => {} },
    registerSection: () => () => {},
  })
  const tool = registrations.find(item => item.name === 'crawl_query')
  assert.ok(tool, '应注册 crawl_query')
  assert.equal(registrations.length, 1)
  await assert.rejects(tool!.execute({ task_id: '../escape' }, context()), /task_id/)
  await assert.rejects(tool!.execute({ task_id: '' }, context()), /task_id/)
})

test('插件同时注册工具与提示段', (t) => {
  const directory = temporaryDirectory(t)
  const plugin = crawlPlugin({ directory })
  const tools: string[] = []
  const sections: string[] = []
  plugin.apply({
    registerTool: (tool) => { tools.push(tool.name); return () => {} },
    registerSection: (section) => { sections.push(section.name); return () => {} },
  })
  assert.deepEqual(tools, ['crawl_query'])
  assert.deepEqual(sections, ['crawl'])
})

test('真实目录下的任务可被 crawl_query 读取', { timeout: 30_000 }, async (t) => {
  // 与 Agent 集成：crawl_query 的结果作为工具输出进入对话。
  const directory = temporaryDirectory(t)
  const id = seedTask(directory)
  const { Agent } = await import('../src/core/index.ts')
  const toolCalls: string[] = []
  let step = 0
  const agent = new Agent({
    llm: {
      async complete({ tools, messages }) {
        toolCalls.push(...tools.map(tool => tool.name))
        if (messages.at(-1)?.role !== 'tool' && ++step === 1) {
          return { toolCalls: [{ id: 'q1', name: 'crawl_query', arguments: { task_id: id } }] }
        }
        return { content: '汇总完成' }
      },
    },
    plugins: [crawlPlugin({ directory })],
  })
  try {
    await agent.run('查询抓取任务', new AbortController().signal)
  } finally {
    agent.dispose()
  }
  assert.ok(toolCalls.includes('crawl_query'))
  const toolMessages = agent.session.snapshot()
    .map(({ payload }) => payload)
    .filter(payload => payload.type === 'message' && payload.message.role === 'tool')
  const output = (toolMessages as { message: { content: string } }[])[0]?.message.content ?? ''
  assert.match(output, /已抓 1/)
})

test('命令行聊天可按任务 ID 读取已保存的正文和来源', { timeout: 5000 }, (t) => {
  const home = temporaryDirectory(t)
  const id = seedTask(join(home, '.dsh-web-agent', 'crawls'))
  const model = `
    import assert from 'node:assert/strict'
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://fixture.invalid/v1/chat/completions')
      const request = JSON.parse(options.body)
      assert(request.tools.some(tool => tool.function.name === 'crawl_query'))
      const last = request.messages.at(-1)
      if (last.role === 'user') {
        assert(last.content.includes(${JSON.stringify(id)}))
        return Response.json({ choices: [{ message: { content: null, tool_calls: [{
          id: 'query-1', function: { name: 'crawl_query', arguments: JSON.stringify({ task_id: ${JSON.stringify(id)} }) },
        }] } }] })
      }
      assert.equal(last.role, 'tool')
      const source = JSON.parse(last.content).sources[0]
      assert.equal(source.title, '文章一')
      assert.match(source.text, /^正文/)
      assert.equal(source.url, 'https://example.com/news/1')
      return Response.json({ choices: [{ message: { content: '已读文章一 [文章一](https://example.com/news/1)〔原文：正文正文〕' } }] })
    }
  `
  const cli = fileURLToPath(new URL('../src/chat.ts', import.meta.url))
  const output = execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(model), cli], {
    env: {
      ...process.env, HOME: home, DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_MODEL: 'fixture',
      TAVILY_API_KEY: 'fixture', DEEPSEEK_BASE_URL: 'https://fixture.invalid/v1',
    },
    input: `读取抓取任务 ${id}\n/exit\n`,
    encoding: 'utf8',
    timeout: 4000,
  })
  assert.match(output, /助手：已读文章一 \[文章一\]\(https:\/\/example\.com\/news\/1\)/)
  assert.match(output, /### 原文证据/)
  assert.match(output, /> 正文正文/)
})
