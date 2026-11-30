import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CrawlRunner } from '../src/web/crawl/runner.ts'
import { extractPageContent } from '../src/web/crawl/extract.ts'
import { loadCrawlTask } from '../src/web/crawl/store.ts'

test('真实 Chrome 发现动态列表并点击加载更多，保留详情、表格和附件', {
  timeout: 25000, skip: process.env.DSH_TEST_BROWSER !== '1' && '设 DSH_TEST_BROWSER=1 启用真实 Chrome 测试',
}, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-render-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const origin = 'https://example.com'
  const entry = origin + '/news/'
  const requested: string[] = []
  const document = `<main id="feed"></main><button type="button">加载更多</button>
    <script src="/news/app.js"></script>`
  const script = `
    const feed = document.querySelector('#feed');
    const button = document.querySelector('button');
    async function add(page) {
      const articles = await (await fetch('/news/data-' + page + '.json')).json();
      for (const item of articles) {
        const link = document.createElement('a');
        link.href = '/news/' + item;
        link.textContent = item;
        feed.append(link);
      }
      if (page === 2) button.remove();
    }
    void add(1);
    button.addEventListener('click', () => add(2));
    fetch('https://outside.example/asset.json').catch(() => {});
    fetch('/news/restricted').catch(() => {});
  `
  const readPage = async (address: string) => {
    requested.push(address)
    const url = new URL(address)
    if (url.pathname === '/robots.txt') return {
      url: address, status: 200, contentType: 'text/plain', text: 'User-agent: *\nDisallow: /news/restricted',
    }
    const assets: Record<string, { text: string; contentType: string }> = {
      '/news/': { text: document, contentType: 'text/html' },
      '/news/app.js': { text: script, contentType: 'application/javascript' },
      '/news/data-1.json': { text: '["article-a"]', contentType: 'application/json' },
      '/news/data-2.json': { text: '["article-a","article-b"]', contentType: 'application/json' },
    }
    if (assets[url.pathname]) return { url: address, status: 200, ...assets[url.pathname] }
    const title = url.pathname.endsWith('-a') ? '第一篇研究公告' : '第二篇研究公告'
    return {
      url: address, status: 200, contentType: 'text/html',
      text: `<main><h1>${title}</h1><p>${'这是一篇公开公告。'.repeat(45)}</p>
        <table><tr><th>项目</th><th>进度</th></tr><tr><td>覆盖</td><td>完整</td></tr></table>
        <a href="/files/report.pdf">附件</a></main>`,
    }
  }
  const runner = CrawlRunner.start({
    directory, scope: { entry, includePrefixes: ['/news/'], excludePrefixes: [], browser: true },
    budget: { maxPages: 2, requestDelayMs: 1, maxDurationMs: 20000 }, readPage,
  })
  await runner.run(new AbortController().signal)
  const details = loadCrawlTask(directory, runner.id).events.flatMap(({ payload }) =>
    payload.type === 'page/result' && payload.record.status === 'fetched' ? [payload.record] : [],
  )
  assert.deepEqual(details.map(item => item.content.title), ['第一篇研究公告', '第二篇研究公告'])
  assert.deepEqual(details.map(item => item.foundFrom), [entry, entry])
  assert.deepEqual(details[1].content.tables, [['项目', '进度'], ['覆盖', '完整']])
  assert.deepEqual(details[1].content.attachments, [origin + '/files/report.pdf'])
  assert(requested.includes(origin + '/news/data-2.json'))
  assert(requested.every(url => url.startsWith(origin) && !url.endsWith('/restricted')))
  assert.equal(requested.filter(url => url.endsWith('/article-a')).length, 1)
})

test('布局表格不被当作数据表格，数据表格保留（对照）', () => {
  // 布局表:纯 <td> 排版,无 <th> 表头(HN 整页形态)——不进 tables
  const layout = extractPageContent(
    '<table><tr><td>导航</td><td><a href="/x">链接</a></td></tr><tr><td>内容</td><td>文字</td></tr></table>',
    'https://example.com/p',
  )
  assert.deepEqual(layout.tables, [])
  // 数据表:带 <th> 表头——进 tables
  const data = extractPageContent(
    '<table><tr><th>列一</th><th>列二</th></tr><tr><td>甲</td><td>乙</td></tr></table>',
    'https://example.com/p',
  )
  assert.deepEqual(data.tables, [['列一', '列二'], ['甲', '乙']])
})
