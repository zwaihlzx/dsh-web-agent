import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { CrawlRunner } from '../src/web/crawl/runner.ts'
import { loadCrawlTask } from '../src/web/crawl/store.ts'
import type { CrawlEvent } from '../src/web/crawl/types.ts'

const scope = { entry: 'https://example.com/news/', includePrefixes: ['/news/'], excludePrefixes: [] }
const budget = { maxPages: 10, maxDurationMs: 60_000, requestDelayMs: 1 }

/** 站点地图:URL → 页面。列表页 L1 → 详情 D1、D2,列表页 L2(下一页)→ D3。 */
const site = new Map<string, { status: number; contentType: string; text: string }>([
  ['https://example.com/robots.txt', { status: 404, contentType: 'text/plain', text: '' }],
  ['https://example.com/news/', {
    status: 200, contentType: 'text/html',
    text: '<html><body><ul><li><a href="/news/d1">第一条</a></li><li><a href="/news/d2">第二条</a></li></ul><a href="/news/2">下一页</a></body></html>',
  }],
  ['https://example.com/news/2', {
    status: 200, contentType: 'text/html',
    text: '<html><body><ul><li><a href="/news/d3">第三条</a></li></ul></body></html>',
  }],
  ['https://example.com/news/d1', {
    status: 200, contentType: 'text/html',
    text: `<html><head><title>第一条</title></head><body><article>${'<p>第一条详情正文。</p>'.repeat(60)}</article></body></html>`,
  }],
  ['https://example.com/news/d2', {
    status: 200, contentType: 'text/html',
    text: `<html><head><title>第二条</title></head><body><article>${'<p>第二条详情正文。</p>'.repeat(60)}</article></body></html>`,
  }],
  ['https://example.com/news/d3', {
    status: 200, contentType: 'text/html',
    text: `<html><head><title>第三条</title></head><body><article>${'<p>第三条详情正文。</p>'.repeat(60)}</article></body></html>`,
  }],
])

const fixtureReadPage = (async (url: string, _signal: AbortSignal) => {
  const page = site.get(url)
  if (!page) return { url, status: 404, contentType: 'text/html', text: '' }
  return { url, ...page }
}) as typeof import('../src/web/crawl/runner.ts').CrawlRunner extends never ? never : any

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-crawl-run-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('闭环:入口 → 列表发现 → 翻页 → 三条详情全部入库,foundFrom 指回列表', async (t) => {
  const directory = temporaryDirectory(t)
  const runner = CrawlRunner.start({ directory, scope, budget, readPage: fixtureReadPage })
  const reason = await runner.run(new AbortController().signal)
  assert.equal(reason, 'completed')
  assert.equal(runner.progress.fetched, 3)
  const task = loadCrawlTask(directory, runner.id)
  const results = task.events.filter(event => event.payload.type === 'page/result')
  assert.equal(results.length, 5) // 3 详情 fetched + 2 个列表页 skipped(列表不落库)
  const fetched = results
    .map(event => event.payload as Extract<CrawlEvent['payload'], { type: 'page/result' }>)
    .filter(payload => payload.record.status === 'fetched')
  assert.deepEqual(fetched.map(payload => payload.record.url).sort(), [
    'https://example.com/news/d1', 'https://example.com/news/d2', 'https://example.com/news/d3',
  ])
  // foundFrom 指回发现它的列表页
  const d3 = fetched.find(payload => payload.record.url === 'https://example.com/news/d3')
  assert.equal(d3?.record.foundFrom, 'https://example.com/news/2')
})

test('预算触顶:maxPages=2 时只抓两条,task/end 记录 max_pages', async (t) => {
  const directory = temporaryDirectory(t)
  const runner = CrawlRunner.start({ directory, scope, budget: { ...budget, maxPages: 2 }, readPage: fixtureReadPage })
  const reason = await runner.run(new AbortController().signal)
  assert.equal(reason, 'max_pages')
  assert.equal(runner.progress.fetched, 2)
})

test('abort 后恢复:已抓的不重抓,未发现的继续,事件无重复', async (t) => {
  const directory = temporaryDirectory(t)
  const controller = new AbortController()
  const readPageWithGate = async (url: string, signal: AbortSignal) => {
    // d1 完成后立刻请求中止:下一页处理在 throwIfAborted 处停下。
    if (url === 'https://example.com/news/d2') controller.abort(new Error('用户停止'))
    return fixtureReadPage(url, signal)
  }
  const runner = CrawlRunner.start({ directory, scope, budget, readPage: readPageWithGate as typeof fixtureReadPage })
  await assert.rejects(runner.run(controller.signal), /用户停止/)
  // d1 与 d2 已经入库(d2 的读取在中止生效前完成);中止后队列不再推进。
  const fetchedBeforeAbort = runner.progress.fetched
  assert.equal(fetchedBeforeAbort >= 1 && fetchedBeforeAbort <= 2, true)

  // 记录第一个任务的事件数,恢复后不应出现重复 page/discovered
  const first = loadCrawlTask(directory, runner.id)
  const discoveredFirst = first.events.filter(event => event.payload.type === 'page/discovered').length

  const resumed = CrawlRunner.resume({ directory, id: runner.id, readPage: fixtureReadPage })
  const reason = await resumed.run(new AbortController().signal)
  assert.equal(reason, 'completed')
  assert.equal(resumed.progress.fetched, 3) // d1 不重抓,补上 d2、d3

  const second = loadCrawlTask(directory, runner.id)
  // 每个 URL 只出现一次发现记录(恢复后推进产生的新发现是合法的)。
  const discoveredUrls = second.events
    .filter(event => event.payload.type === 'page/discovered')
    .map(event => (event.payload as Extract<CrawlEvent['payload'], { type: 'page/discovered' }>).url)
  assert.equal(new Set(discoveredUrls).size, discoveredUrls.length)
  assert.ok(discoveredUrls.length >= discoveredFirst)
  // d1 只入库一次
  const d1Results = second.events
    .filter(event => event.payload.type === 'page/result'
      && (event.payload as Extract<CrawlEvent['payload'], { type: 'page/result' }>).record.url === 'https://example.com/news/d1')
  assert.equal(d1Results.length, 1)
})

test('robots 禁止:页面记 skipped(robots_disallow),不读正文', async (t) => {
  const directory = temporaryDirectory(t)
  const readPage = (async (url: string, signal: AbortSignal) => {
    if (url === 'https://example.com/robots.txt') {
      return { url, status: 200, contentType: 'text/plain', text: 'User-agent: *\nDisallow: /news/\n' }
    }
    return fixtureReadPage(url, signal)
  }) as typeof fixtureReadPage
  const runner = CrawlRunner.start({ directory, scope, budget, readPage })
  await runner.run(new AbortController().signal)
  const task = loadCrawlTask(directory, runner.id)
  const skippedResult = task.events
    .map(event => event.payload as Extract<CrawlEvent['payload'], { type: 'page/result' }>)
    .find(payload => payload.type === 'page/result' && payload.record.status === 'skipped')
  assert.equal(skippedResult?.record.reason, 'robots_disallow')
  assert.equal(runner.progress.fetched, 0)
})

test('恢复已完成的任务被拒绝', async (t) => {
  const directory = temporaryDirectory(t)
  const runner = CrawlRunner.start({ directory, scope, budget, readPage: fixtureReadPage })
  await runner.run(new AbortController().signal)
  assert.throws(() => CrawlRunner.resume({ directory, id: runner.id }), /已结束/)
})
