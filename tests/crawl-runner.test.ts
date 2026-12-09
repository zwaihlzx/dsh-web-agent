import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { crawlReportMarkdown, crawlView } from '../src/local-crawl-view.ts'
import { CrawlRunner } from '../src/web/crawl/runner.ts'
import { CrawlLog, createCrawlTask, loadCrawlTask } from '../src/web/crawl/store.ts'
import { maxCrawlPages, type CrawlEvent, type FetchedPage } from '../src/web/crawl/types.ts'

const scope = { entry: 'https://example.com/news/', includePrefixes: ['/news/'], excludePrefixes: [] }
const budget = { maxPages: 10, maxDurationMs: 60_000, requestDelayMs: 1 }

/** 站点地图：URL → 页面。列表页 L1 → 详情 D1、D2,列表页 L2(下一页)→ D3。 */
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

test('闭环：入口 → 列表发现 → 翻页 → 三条详情全部入库，foundFrom 指回列表', async (t) => {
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

test('预算触顶：maxPages=2 时只抓两条，task/end 记录 max_pages', async (t) => {
  const directory = temporaryDirectory(t)
  const runner = CrawlRunner.start({ directory, scope, budget: { ...budget, maxPages: 2 }, readPage: fixtureReadPage })
  const reason = await runner.run(new AbortController().signal)
  assert.equal(reason, 'max_pages')
  assert.equal(runner.progress.fetched, 2)
})

test('抓取预算拒绝超过页数硬上限', (t) => {
  const directory = temporaryDirectory(t)
  assert.throws(
    () => CrawlRunner.start({ directory, scope, budget: { ...budget, maxPages: maxCrawlPages + 1 }, readPage: fixtureReadPage }),
    /抓取预算无效/,
  )
})

test('abort 后恢复：已抓的不重抓，未发现的继续，事件无重复', async (t) => {
  const directory = temporaryDirectory(t)
  const controller = new AbortController()
  const readPageWithGate = async (url: string, signal: AbortSignal) => {
    // d1 完成后立刻请求中止：下一页处理在 throwIfAborted 处停下。
    if (url === 'https://example.com/news/d2') controller.abort(new Error('用户停止'))
    return fixtureReadPage(url, signal)
  }
  const runner = CrawlRunner.start({ directory, scope, budget, readPage: readPageWithGate as typeof fixtureReadPage })
  await assert.rejects(runner.run(controller.signal), /用户停止/)
  // d1 与 d2 已经入库（d2 的读取在中止生效前完成）;中止后队列不再推进。
  const fetchedBeforeAbort = runner.progress.fetched
  assert.equal(fetchedBeforeAbort >= 1 && fetchedBeforeAbort <= 2, true)

  // 记录第一个任务的事件数，恢复后不应出现重复 page/discovered
  const first = loadCrawlTask(directory, runner.id)
  const discoveredFirst = first.events.filter(event => event.payload.type === 'page/discovered').length

  const resumed = CrawlRunner.resume({ directory, id: runner.id, readPage: fixtureReadPage })
  const stale = CrawlRunner.resume({ directory, id: runner.id, readPage: fixtureReadPage })
  const reason = await resumed.run(new AbortController().signal)
  assert.equal(reason, 'completed')
  assert.equal(resumed.progress.fetched, 3) // d1 不重抓，补上 d2、d3
  await assert.rejects(stale.run(new AbortController().signal), /任务记录已更新/)

  const second = loadCrawlTask(directory, runner.id)
  // 每个 URL 只出现一次发现记录（恢复后推进产生的新发现是合法的）。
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

test('robots 禁止：页面记 skipped(robots_disallow),不读正文', async (t) => {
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
  const skipped = skippedResult?.record
  assert.equal(skipped?.status === 'skipped' ? skipped.reason : undefined, 'robots_disallow')
  assert.equal(runner.progress.fetched, 0)
})

test('非 HTML 页面按 unsupported_type 跳过，不伪装成超出范围', async (t) => {
  const directory = temporaryDirectory(t)
  const readPage = (async (url: string) => {
    if (url === 'https://example.com/robots.txt') return { url, status: 404, contentType: 'text/plain', text: '' }
    if (url === 'https://example.com/news/') {
      return { url, status: 200, contentType: 'text/html', text: '<html><body><a href="/news/data.json">数据</a></body></html>' }
    }
    if (url === 'https://example.com/news/data.json') {
      return { url, status: 200, contentType: 'application/json', text: '{"ok":true}' }
    }
    return { url, status: 404, contentType: 'text/html', text: '' }
  }) as typeof fixtureReadPage
  const runner = CrawlRunner.start({ directory, scope, budget, readPage })
  await runner.run(new AbortController().signal)
  const task = loadCrawlTask(directory, runner.id)
  const skipped = task.events
    .map(event => event.payload as Extract<CrawlEvent['payload'], { type: 'page/result' }>)
    .find(payload => payload.type === 'page/result'
      && payload.record.status === 'skipped' && payload.record.url.endsWith('/data.json'))
  assert.equal(skipped?.record.status === 'skipped' ? skipped.record.reason : undefined, 'unsupported_type')
  assert.equal(runner.progress.fetched, 0)
})

test('恢复已完成的任务被拒绝', async (t) => {
  const directory = temporaryDirectory(t)
  const runner = CrawlRunner.start({ directory, scope, budget, readPage: fixtureReadPage })
  await runner.run(new AbortController().signal)
  assert.throws(() => CrawlRunner.resume({ directory, id: runner.id }), /已结束/)
})

test('浏览器模式下静态完整的页面不渲染,渲染失败也回退静态', async (t) => {
  const directory = temporaryDirectory(t)
  let renders = 0
  const fakeBrowser = {
    async render() {
      renders++
      throw new Error('渲染超时')
    },
    async close() {},
  }
  const detailHtml = `<html><head><title>静态详情</title></head><body><article>${'<p>静态正文内容。</p>'.repeat(60)}</article></body></html>`
  const listHtml = '<html><body><ul>'
    + '<li><a href="/news/s1">一条</a></li><li><a href="/news/s2">二条</a></li><li><a href="/news/s3">三条</a></li>'
    + '</ul></body></html>'
  const site = new Map<string, { status: number; contentType: string; text: string }>([
    ['https://example.com/robots.txt', { status: 404, contentType: 'text/plain', text: '' }],
    ['https://example.com/news/', { status: 200, contentType: 'text/html', text: listHtml }],
    ['https://example.com/news/s1', { status: 200, contentType: 'text/html', text: detailHtml }],
    ['https://example.com/news/s2', { status: 200, contentType: 'text/html', text: detailHtml }],
    ['https://example.com/news/s3', { status: 200, contentType: 'text/html', text: detailHtml }],
  ])
  const readPage = (async (url: string, signal: AbortSignal) => {
    const page = site.get(url)
    if (!page) return { url, status: 404, contentType: 'text/html', text: '' }
    return { url, ...page }
  }) as typeof import('../src/web/http.ts').readPublicPage
  // 用 runner 的 browser 选项,注入假 browser(仅暴露 render/close)
  const runner = CrawlRunner.start({
    directory,
    scope: { entry: 'https://example.com/news/', includePrefixes: [], excludePrefixes: [], browser: true },
    budget: { maxPages: 5, maxDurationMs: 60_000, requestDelayMs: 1 },
    readPage,
  })
  // 替换 runner 私有 browser(测试注入点)
  ;(runner as unknown as { browser: unknown }).browser = fakeBrowser
  const reason = await runner.run(new AbortController().signal)
  assert.equal(reason, 'completed')
  // 静态页面链接/正文完整:一次渲染都不该发生
  assert.equal(renders, 0)
  assert.equal(runner.progress.fetched, 3)
  const task = loadCrawlTask(directory, runner.id)
  const fetched = task.events
    .map(({ payload }) => payload.type === 'page/result' ? payload.record : undefined)
    .find(record => record?.status === 'fetched')
  assert.equal(fetched?.content.title, '静态详情')
})

test('浏览器模式下静态空页面渲染失败,回退静态而非 failed', async (t) => {
  const directory = temporaryDirectory(t)
  let renders = 0
  const fakeBrowser = {
    async render() {
      renders++
      throw new Error('渲染超时')
    },
    async close() {},
  }
  // 空 body + script:静态不完整,触发渲染;渲染抛错→回退静态→正文仍空→列表页跳过
  const emptyJsHtml = '<html><body><div id="feed"></div><script src="/app.js"></script></body></html>'
  const site = new Map<string, { status: number; contentType: string; text: string }>([
    ['https://example.com/robots.txt', { status: 404, contentType: 'text/plain', text: '' }],
    ['https://example.com/news/', { status: 200, contentType: 'text/html', text: emptyJsHtml }],
  ])
  const readPage = (async (url: string, signal: AbortSignal) => {
    const page = site.get(url)
    if (!page) return { url, status: 404, contentType: 'text/html', text: '' }
    return { url, ...page }
  }) as typeof import('../src/web/http.ts').readPublicPage
  const runner = CrawlRunner.start({
    directory,
    scope: { entry: 'https://example.com/news/', includePrefixes: [], excludePrefixes: [], browser: true },
    budget: { maxPages: 5, maxDurationMs: 60_000, requestDelayMs: 1 },
    readPage,
  })
  ;(runner as unknown as { browser: unknown }).browser = fakeBrowser
  await runner.run(new AbortController().signal)
  assert.equal(renders, 1)
  // 渲染失败不落 failed:页面按静态空内容处理,记 js_required 跳过
  assert.equal(runner.progress.failed, 0)
  assert.equal(runner.progress.skipped, 1)
})

const detailPage = (title: string, canonical?: string, extra = '') =>
  `<html><head><title>${title}</title>${canonical ? `<link rel="canonical" href="${canonical}">` : ''}</head>`
  + `<body><article>${'<p>可核对的正文内容。'.repeat(50)}</p>${extra}</article></body></html>`

function recordingReader(
  site: Map<string, { status: number; contentType: string; text: string }>,
  requests: string[],
) {
  return (async (url: string) => {
    requests.push(url)
    const page = site.get(url)
    if (!page) return { url, status: 404, contentType: 'text/html', text: '' }
    return { url, ...page }
  }) as typeof import('../src/web/http.ts').readPublicPage
}

const pageRequests = (requests: string[]) => requests.filter(url => !url.endsWith('/robots.txt'))

test('副本先读到正文:引用副本,未读的原版按重复跳过且不再请求', async (t) => {
  const directory = temporaryDirectory(t)
  const requests: string[] = []
  const copy = 'https://example.com/news/copy'
  const real = 'https://example.com/news/real'
  const site = new Map<string, { status: number; contentType: string; text: string }>([
    ['https://example.com/robots.txt', { status: 404, contentType: 'text/plain', text: '' }],
    ['https://example.com/news/', {
      status: 200, contentType: 'text/html',
      text: '<html><body><a href="/news/copy">副本</a> <a href="/news/real">原版</a></body></html>',
    }],
    [copy, { status: 200, contentType: 'text/html', text: detailPage('规范详情', real) }],
    [real, { status: 404, contentType: 'text/html', text: '' }],
  ])
  const runner = CrawlRunner.start({
    directory, scope: { entry: 'https://example.com/news/', includePrefixes: [], excludePrefixes: [], browser: false },
    budget, readPage: recordingReader(site, requests),
  })
  await runner.run(new AbortController().signal)

  const records = task_records(directory, runner.id)
  const fetched = records.filter(record => record.status === 'fetched')
  assert.equal(fetched.length, 1)
  assert.equal(fetched[0].url, copy)
  assert.equal(fetched[0].content.sourceUrl, copy)
  assert.equal(fetched[0].canonicalUrl, real)
  const original = records.find(record => record.url === real)
  assert.equal(original?.status, 'skipped')
  if (original?.status === 'skipped') assert.equal(original.reason, 'duplicate')
  assert.ok(!pageRequests(requests).includes(real))
  const report = crawlReportMarkdown(crawlView(loadCrawlTask(directory, runner.id), false))
  assert.ok(report.includes(`网址：${copy}`))
  assert.ok(report.includes(`规范地址：${real}`))
})

test('原版先返回 404:副本仍保存,引用指向实际读到的副本', async (t) => {
  const directory = temporaryDirectory(t)
  const requests: string[] = []
  const copy = 'https://example.com/news/copy'
  const real = 'https://example.com/news/real'
  const site = new Map<string, { status: number; contentType: string; text: string }>([
    ['https://example.com/robots.txt', { status: 404, contentType: 'text/plain', text: '' }],
    ['https://example.com/news/', {
      status: 200, contentType: 'text/html',
      text: '<html><body><a href="/news/real">原版</a> <a href="/news/copy">副本</a></body></html>',
    }],
    [real, { status: 404, contentType: 'text/html', text: '' }],
    [copy, { status: 200, contentType: 'text/html', text: detailPage('副本详情', real) }],
  ])
  const runner = CrawlRunner.start({
    directory, scope: { entry: 'https://example.com/news/', includePrefixes: [], excludePrefixes: [], browser: false },
    budget, readPage: recordingReader(site, requests),
  })
  await runner.run(new AbortController().signal)

  const records = task_records(directory, runner.id)
  const failed = records.find(record => record.url === real)
  assert.equal(failed?.status, 'failed')
  if (failed?.status === 'failed') assert.equal(failed.code, 'http_404')
  const fetched = records.filter(record => record.status === 'fetched')
  assert.equal(fetched.length, 1)
  assert.equal(fetched[0].url, copy)
  assert.equal(fetched[0].content.sourceUrl, copy)
  assert.equal(fetched[0].canonicalUrl, real)
  assert.ok(pageRequests(requests).includes(real))
  assert.ok(pageRequests(requests).includes(copy))
  const report = crawlReportMarkdown(crawlView(loadCrawlTask(directory, runner.id), false))
  assert.ok(report.includes(`网址：${copy}`))
})

test('原版先成功:副本跳过,引用原版;跨域 canonical 不生效', async (t) => {
  const directory = temporaryDirectory(t)
  const requests: string[] = []
  const real = 'https://example.com/news/real'
  const copy = 'https://example.com/news/copy'
  const foreign = 'https://example.com/news/foreign'
  const site = new Map<string, { status: number; contentType: string; text: string }>([
    ['https://example.com/robots.txt', { status: 404, contentType: 'text/plain', text: '' }],
    ['https://example.com/news/', {
      status: 200, contentType: 'text/html',
      text: '<html><body><a href="/news/real">原版</a> <a href="/news/copy">副本</a> <a href="/news/foreign">跨域声明</a></body></html>',
    }],
    [real, { status: 200, contentType: 'text/html', text: detailPage('原版详情') }],
    [copy, { status: 200, contentType: 'text/html', text: detailPage('副本详情', real) }],
    [foreign, { status: 200, contentType: 'text/html', text: detailPage('跨域详情', 'https://other.example/canonical') }],
  ])
  const runner = CrawlRunner.start({
    directory, scope: { entry: 'https://example.com/news/', includePrefixes: [], excludePrefixes: [], browser: false },
    budget, readPage: recordingReader(site, requests),
  })
  await runner.run(new AbortController().signal)

  const records = task_records(directory, runner.id)
  const fetched = records.filter(record => record.status === 'fetched')
  assert.deepEqual(fetched.map(record => record.url).sort(), [foreign, real])
  assert.equal(fetched.find(record => record.url === foreign)?.canonicalUrl, undefined)
  const duplicate = records.find(record => record.url === copy)
  assert.equal(duplicate?.status, 'skipped')
  if (duplicate?.status === 'skipped') assert.equal(duplicate.reason, 'duplicate')
  // 副本身份仍会被请求一次以发现 canonical,但不会保存正文。
  assert.ok(pageRequests(requests).includes(copy))
  const report = crawlReportMarkdown(crawlView(loadCrawlTask(directory, runner.id), false))
  assert.ok(report.includes(`网址：${real}`))
  assert.ok(report.includes(`网址：${foreign}`))
  assert.ok(!report.includes(`网址：${copy}`))
})

test('副本保存后才从正文发现的原版不再请求,按重复跳过', async (t) => {
  const directory = temporaryDirectory(t)
  const requests: string[] = []
  const copy = 'https://example.com/news/copy'
  const real = 'https://example.com/news/real'
  const site = new Map<string, { status: number; contentType: string; text: string }>([
    ['https://example.com/robots.txt', { status: 404, contentType: 'text/plain', text: '' }],
    ['https://example.com/news/', {
      status: 200, contentType: 'text/html', text: '<html><body><a href="/news/copy">副本</a></body></html>',
    }],
    [copy, {
      status: 200, contentType: 'text/html',
      text: detailPage('副本详情', real, '<a href="/news/real">原版链接</a>'),
    }],
    [real, { status: 200, contentType: 'text/html', text: detailPage('原版详情') }],
  ])
  const runner = CrawlRunner.start({
    directory, scope: { entry: 'https://example.com/news/', includePrefixes: [], excludePrefixes: [], browser: false },
    budget, readPage: recordingReader(site, requests),
  })
  await runner.run(new AbortController().signal)

  const records = task_records(directory, runner.id)
  assert.deepEqual(records.filter(record => record.status === 'fetched').map(record => record.url), [copy])
  const discoveredLater = records.find(record => record.url === real)
  assert.equal(discoveredLater?.status, 'skipped')
  if (discoveredLater?.status === 'skipped') assert.equal(discoveredLater.reason, 'duplicate')
  assert.ok(!pageRequests(requests).includes(real))
})

test('副本实际地址带查询参数时,详情判定仍以 canonical 为准', async (t) => {
  const directory = temporaryDirectory(t)
  const requests: string[] = []
  const copy = 'https://example.com/news/copy?id=abc'
  const real = 'https://example.com/news/real'
  const site = new Map<string, { status: number; contentType: string; text: string }>([
    ['https://example.com/robots.txt', { status: 404, contentType: 'text/plain', text: '' }],
    ['https://example.com/news/', {
      status: 200, contentType: 'text/html', text: '<html><body><a href="/news/copy?id=abc">副本</a></body></html>',
    }],
    [copy, { status: 200, contentType: 'text/html', text: detailPage('带参数详情', real) }],
  ])
  const runner = CrawlRunner.start({
    directory, scope: { entry: 'https://example.com/news/', includePrefixes: [], excludePrefixes: [], browser: false },
    budget, readPage: recordingReader(site, requests),
  })
  await runner.run(new AbortController().signal)

  const records = task_records(directory, runner.id)
  const fetched = records.filter(record => record.status === 'fetched')
  assert.equal(fetched.length, 1)
  assert.equal(fetched[0].url, copy)
  assert.equal(fetched[0].canonicalUrl, real)
})

test('中断恢复后正文、来源链接与去重状态保持一致', async (t) => {
  const directory = temporaryDirectory(t)
  const requests: string[] = []
  const copy = 'https://example.com/news/copy'
  const real = 'https://example.com/news/real'
  const second = 'https://example.com/news/second'
  const controller = new AbortController()
  const site = new Map<string, { status: number; contentType: string; text: string }>([
    ['https://example.com/robots.txt', { status: 404, contentType: 'text/plain', text: '' }],
    ['https://example.com/news/', {
      status: 200, contentType: 'text/html',
      text: '<html><body><a href="/news/copy">副本</a> <a href="/news/second">第二条</a></body></html>',
    }],
    [copy, {
      status: 200, contentType: 'text/html',
      text: detailPage('副本详情', real, '<a href="/news/real">原版链接</a>'),
    }],
    [second, { status: 200, contentType: 'text/html', text: detailPage('第二条详情') }],
    [real, { status: 404, contentType: 'text/html', text: '' }],
  ])
  const readPage = (async (url: string) => {
    requests.push(url)
    if (url === copy) controller.abort(new Error('用户停止'))
    const page = site.get(url)
    if (!page) return { url, status: 404, contentType: 'text/html', text: '' }
    return { url, ...page }
  }) as typeof import('../src/web/http.ts').readPublicPage
  const runner = CrawlRunner.start({
    directory, scope: { entry: 'https://example.com/news/', includePrefixes: [], excludePrefixes: [], browser: false },
    budget, readPage,
  })
  await assert.rejects(runner.run(controller.signal), /用户停止/)

  const copyReadsBeforeResume = requests.filter(url => url === copy).length
  assert.equal(copyReadsBeforeResume, 1)
  assert.equal(requests.filter(url => url === real).length, 0)

  const resumed = CrawlRunner.resume({ directory, id: runner.id, readPage })
  await resumed.run(new AbortController().signal)

  assert.equal(resumed.progress.fetched, 2)
  assert.equal(requests.filter(url => url === copy).length, 1)
  assert.equal(requests.filter(url => url === real).length, 0)
  const records = task_records(directory, runner.id)
  const copies = records.filter((record): record is FetchedPage => record.status === 'fetched' && record.url === copy)
  assert.equal(copies.length, 1)
  const copyRecord = copies[0]!
  assert.equal(copyRecord.canonicalUrl, real)
  assert.equal(copyRecord.content.sourceUrl, copy)
  const original = records.find(record => record.url === real)
  assert.equal(original?.status, 'skipped')
  if (original?.status === 'skipped') assert.equal(original.reason, 'duplicate')
  assert.ok(task_records(directory, runner.id).some(record => record.status === 'fetched' && record.url === second))
})

test('恢复时从 canonicalUrl 重建去重状态,已被代表的原版不再请求', async (t) => {
  const directory = temporaryDirectory(t)
  const requests: string[] = []
  const copy = 'https://example.com/news/copy'
  const real = 'https://example.com/news/real'
  const task = createCrawlTask(directory, { type: 'task/start', entry: scope.entry, scope, budget })
  const log = new CrawlLog(task)
  log.append({ type: 'page/discovered', url: real, foundFrom: scope.entry })
  log.append({
    type: 'page/result', url: copy, record: {
      url: copy, canonicalUrl: real, status: 'fetched',
      content: { title: '副本', text: '正文'.repeat(300), section: '/news/', tables: [], attachments: [] },
      fetchedAt: '2026-11-26T00:00:00.000Z',
    },
  })
  const readPage = (async (url: string) => {
    requests.push(url)
    return { url, status: 404, contentType: 'text/html', text: '' }
  }) as typeof import('../src/web/http.ts').readPublicPage
  const runner = CrawlRunner.resume({ directory, id: task.id, readPage })
  await runner.run(new AbortController().signal)

  assert.equal(pageRequests(requests).length, 0)
  const records = task_records(directory, task.id)
  const original = records.find(record => record.url === real)
  assert.equal(original?.status, 'skipped')
  if (original?.status === 'skipped') assert.equal(original.reason, 'duplicate')
  assert.equal(records.filter(record => record.status === 'fetched' && record.url === copy).length, 1)
})

function task_records(directory: string, id: string) {
  return loadCrawlTask(directory, id).events.flatMap(({ payload }) => payload.type === 'page/result' ? [payload.record] : [])
}
