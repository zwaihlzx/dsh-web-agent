import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { CrawlRunner } from '../src/web/crawl/runner.ts'
import { crawlsDirectory, main, report } from '../src/crawl-cli.ts'
import { CrawlLog, createCrawlTask, loadCrawlTask } from '../src/web/crawl/store.ts'
import type { CrawlEvent } from '../src/web/crawl/types.ts'

const run = promisify(execFile)

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-crawl-cli-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** 构造一份已完成的任务记录，供 report 测试使用。 */
function seedTask(directory: string): string {
  const scope = { entry: 'https://example.com/news/', includePrefixes: ['/news/'], excludePrefixes: [] }
  const budget = { maxPages: 5, maxDurationMs: 60_000, requestDelayMs: 1 }
  const task = createCrawlTask(directory, { type: 'task/start', entry: scope.entry, scope, budget })
  const log = new CrawlLog(task)
  log.append({ type: 'page/discovered', url: 'https://example.com/news/', foundFrom: undefined })
  log.append({ type: 'page/result', url: 'https://example.com/news/', record: {
    url: 'https://example.com/news/', status: 'skipped', reason: 'duplicate',
  } })
  log.append({ type: 'page/discovered', url: 'https://example.com/news/1', foundFrom: 'https://example.com/news/' })
  log.append({ type: 'page/result', url: 'https://example.com/news/1', record: {
    url: 'https://example.com/news/1', foundFrom: 'https://example.com/news/', status: 'fetched',
    content: { title: '文章一', text: '正文', section: '通知公告', tables: [['列']], attachments: ['https://example.com/f.pdf'] },
    fetchedAt: '2026-11-26T08:00:00.000Z',
  } })
  log.append({ type: 'page/result', url: 'https://example.com/news/2', record: {
    url: 'https://example.com/news/2', status: 'failed', code: 'read_timeout', error: '读取超时',
  } })
  log.append({ type: 'task/end', reason: 'completed', summary: { discovered: 2, fetched: 1, skipped: 1, failed: 1 } })
  return task.id
}

test('报告输出四态汇总、来源链、跳过原因与失败错误码', (t) => {
  const directory = temporaryDirectory(t)
  const id = seedTask(directory)
  const lines: string[] = []
  const original = console.log
  console.log = (line: string) => { lines.push(line) }
  try {
    report(directory, id)
  } finally {
    console.log = original
  }
  const text = lines.join('\n')
  assert.match(text, /已抓 1 · 跳过 1 · 失败 1/)
  assert.match(text, /发现自：https:\/\/example.com\/news\//)
  assert.match(text, /\[duplicate\] https:\/\/example.com\/news\//)
  assert.match(text, /\[read_timeout\] https:\/\/example.com\/news\/2/)
  assert.match(text, /附件：https:\/\/example.com\/f\.pdf/)
  assert.match(text, /队列清空（完成）/)
})

test('CLI 帮助与错误参数处理', { timeout: 10_000 }, async () => {
  const help = await run('node', ['src/crawl-cli.ts', '--help'], { cwd: process.cwd() })
  assert.match(help.stdout, /--section/)
  assert.match(help.stdout, /--report/)
  await assert.rejects(run('node', ['src/crawl-cli.ts', '--bogus'], { cwd: process.cwd() }), /未知参数/)
  await assert.rejects(
    run('node', ['src/crawl-cli.ts', 'https://example.com/', '--max-pages', '1001'], { cwd: process.cwd() }),
    (error: { stderr: string }) => /--max-pages 需要 1–1000 的整数/.test(error.stderr),
  )
  // 无参数：打印用法并以非零退出（execFile 按非零退出码判定为错误）。
  await assert.rejects(run('node', ['src/crawl-cli.ts'], { cwd: process.cwd() }))
})

test('入口 URL 拒绝非公网地址', { timeout: 10_000 }, async () => {
  await assert.rejects(
    run('node', ['src/crawl-cli.ts', 'http://localhost/x', '--max-pages', '1'], { cwd: process.cwd() }),
    (error: { stderr: string }) => /本机、内网|禁止/.test(error.stderr),
  )
})

test('crawlsDirectory 指向用户主目录', () => {
  assert.match(crawlsDirectory(), /\.dsh-web-agent\/crawls$/)
})
