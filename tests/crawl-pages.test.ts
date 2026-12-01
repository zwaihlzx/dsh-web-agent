import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { partitionCrawlPages, unfinishedLabel } from '../src/ui/crawl-pages.js'

test('抓取页把成功项提前，跳过和失败保持原顺序', () => {
  const records = [
    { url: 'https://example.com/skip', status: 'skipped', reason: 'js_required' },
    { url: 'https://example.com/ok-1', status: 'fetched', content: { title: '第一篇' } },
    { url: 'https://example.com/fail', status: 'failed', code: 'read_timeout' },
    { url: 'https://example.com/ok-2', status: 'fetched', content: { title: '第二篇' } },
  ]
  const { fetched, unfinished } = partitionCrawlPages(records)
  assert.deepEqual(fetched.map(record => record.url), ['https://example.com/ok-1', 'https://example.com/ok-2'])
  assert.deepEqual(unfinished.map(record => record.url), ['https://example.com/skip', 'https://example.com/fail'])
  assert.equal(unfinishedLabel(unfinished[0]), '跳过')
  assert.equal(unfinishedLabel(unfinished[1]), '失败')
})

test('只有成功项时不生成未抓取区块，全部失败时成功列表为空', () => {
  const success = partitionCrawlPages([{ url: 'https://example.com/ok', status: 'fetched' }])
  assert.equal(success.fetched.length, 1)
  assert.equal(success.unfinished.length, 0)
  const failure = partitionCrawlPages([
    { url: 'https://example.com/skip', status: 'skipped' },
    { url: 'https://example.com/fail', status: 'failed' },
  ])
  assert.equal(failure.fetched.length, 0)
  assert.equal(failure.unfinished.length, 2)
})

test('抓取页未抓取记录展开后才挂载，按批显示并保留同任务进度', {
  timeout: 15000, skip: process.env.DSH_TEST_BROWSER !== '1' && '设 DSH_TEST_BROWSER=1 启用真实 Chrome 测试',
}, async (t) => {
  const { chromium } = await import('playwright-core')
  const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ serviceWorkers: 'block' })
  const origin = 'https://crawl-ui.example'
  const entry = 'https://example.com/news'
  let largeCount = 1000
  const tasks = () => [
    { id: 'large', entry, status: 'completed', counts: { discovered: largeCount, fetched: 0, skipped: 0, failed: largeCount } },
    { id: 'small', entry: entry + '/small', status: 'completed', counts: { discovered: 51, fetched: 0, skipped: 51, failed: 0 } },
  ]
  const assets: Record<string, [path: string, contentType: string]> = {
    '/crawl': ['../src/ui/crawl.html', 'text/html'],
    '/crawl.js': ['../src/ui/crawl.js', 'text/javascript'],
    '/answer.js': ['../src/ui/answer.js', 'text/javascript'],
    '/crawl-pages.js': ['../src/ui/crawl-pages.js', 'text/javascript'],
    '/local-api.js': ['../src/local-api.js', 'text/javascript'],
    '/styles.css': ['../src/ui/styles.css', 'text/css'],
  }
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/api/crawls') return route.fulfill({ json: tasks() })
    if (url.pathname === '/api/crawls/large' || url.pathname === '/api/crawls/small') {
      const large = url.pathname.endsWith('large')
      return route.fulfill({ json: { pages: Array.from({ length: large ? largeCount : 51 }, (_, index) => ({
        url: `${entry}/${large ? 'failed' : 'skipped'}-${index}`,
        status: large ? 'failed' : 'skipped',
        reason: large ? 'read_timeout' : 'navigation_page',
      })) } })
    }
    const asset = assets[url.pathname]
    if (!asset) return route.abort()
    return route.fulfill({ body: await readFile(new URL(asset[0], import.meta.url)), contentType: asset[1] + '; charset=utf-8' })
  })
  await page.goto(origin + '/crawl')
  const summary = page.locator('#crawl-pages details[data-unfetched] > summary')
  const rows = page.locator('.crawl-unfetched-item')
  const more = page.getByRole('button', { name: '显示更多', exact: true })
  const task = page.locator('#crawl-tasks')
  await summary.waitFor()
  assert.match(await summary.innerText(), /1000/)
  assert.equal(await rows.count(), 0)

  await summary.click()
  await rows.first().waitFor()
  assert.equal(await rows.count(), 50)
  await more.click()
  assert.equal(await rows.count(), 100)
  assert.match(await rows.nth(50).innerText(), /failed-50/)

  largeCount++
  await task.dispatchEvent('change')
  await page.getByText('未抓取的页面（1001）', { exact: true }).waitFor()
  assert.equal(await rows.count(), 100)
  await summary.click()
  await rows.first().waitFor({ state: 'detached' })
  assert.equal(await rows.count(), 0)
  await summary.click()
  await rows.first().waitFor()
  assert.equal(await rows.count(), 100)

  await task.selectOption('small')
  await page.getByText('未抓取的页面（51）', { exact: true }).waitFor()
  assert.equal(await rows.count(), 0)
  await summary.click()
  await rows.first().waitFor()
  assert.equal(await rows.count(), 50)
  await more.click()
  assert.equal(await rows.count(), 51)
  assert.equal(await more.count(), 0)
})
