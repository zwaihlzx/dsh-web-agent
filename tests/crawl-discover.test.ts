import assert from 'node:assert/strict'
import test from 'node:test'
import { canonicalOf, extractPaginationLinks, extractScopedLinks, inScope, normalizeLink } from '../src/web/crawl/discover.ts'
import { extractPageContent, looksLikeDetail } from '../src/web/crawl/extract.ts'
import type { CrawlScopeSpec } from '../src/web/crawl/types.ts'

const entry = 'https://example.com/news/'
const scope: CrawlScopeSpec = { entry, includePrefixes: ['/news/'], excludePrefixes: ['/news/private/'] }
const base = new URL(entry)

test('链接归一化：补全相对路径、剥跟踪参数与 hash、拒绝非法协议和内网', () => {
  assert.equal(normalizeLink('/news/a?utm_source=x&id=1#frag', base), 'https://example.com/news/a?id=1')
  assert.equal(normalizeLink('detail/2', new URL('https://example.com/news/list/')), 'https://example.com/news/list/detail/2')
  assert.equal(normalizeLink('https://example.com/news/b?', base), 'https://example.com/news/b')
  assert.equal(normalizeLink('mailto:a@b.com', base), null)
  assert.equal(normalizeLink('javascript:void(0)', base), null)
  assert.equal(normalizeLink('http://localhost/x', base), null)
  assert.equal(normalizeLink('http://127.0.0.1/x', base), null)
  assert.equal(normalizeLink('https://user:pass@example.com/', base), null)
  assert.equal(normalizeLink('https://example.com:8080/', base), null)
})

test('范围判定：同 host、include 前缀、exclude 优先、跨站拒绝', () => {
  assert.equal(inScope('https://example.com/news/a', scope), true)
  assert.equal(inScope('https://example.com/news/deep/b', scope), true)
  assert.equal(inScope('https://example.com/about', scope), false)
  assert.equal(inScope('https://example.com/news/private/x', scope), false)
  assert.equal(inScope('https://other.example/news/a', scope), false)
  // include 为空时默认同 host 全站:详情页常在不同目录(列表 /news、详情 /item),收窄会挡住它们。
  assert.equal(inScope('https://example.com/news/a', { entry, includePrefixes: [], excludePrefixes: [] }), true)
  assert.equal(inScope('https://example.com/item?id=1', { entry, includePrefixes: [], excludePrefixes: [] }), true)
  assert.equal(inScope('https://example.com/other/x', { entry, includePrefixes: [], excludePrefixes: [] }), true)
  assert.equal(inScope('https://other.example/news/a', { entry, includePrefixes: [], excludePrefixes: [] }), false)
})

test('范围判定拒绝编码路径绕过 include/exclude', () => {
  assert.equal(inScope('https://example.com/news/..%2fadmin', scope), false)
  assert.equal(inScope('https://example.com/news/%2e%2e%2fprivate/x', scope), false)
  assert.equal(inScope('https://example.com/news%2F..%2Fadmin', scope), false)
  assert.equal(inScope('https://example.com/news/private%2Fsecret', scope), false)
  assert.equal(inScope('https://example.com/news/private%5csecret', scope), false)
  // 普通编码字符解码后仍在范围内，不应被一并拒绝。
  assert.equal(inScope('https://example.com/news/%6eews', scope), true)
})

test('页面链接提取：去重、范围内过滤、追踪链接归一后合并', () => {
  const html = `
    <a href="/news/1">1</a>
    <a href="/news/1?utm_source=rss">重复</a>
    <a href="/news/2#top">带锚点</a>
    <a href="/about">范围外</a>
    <a href="https://other.com/news/3">跨站</a>
    <a href="javascript:void(0)">无效</a>
  `
  const links = extractScopedLinks(html, entry, scope)
  assert.deepEqual(links.map(link => link.url), ['https://example.com/news/1', 'https://example.com/news/2'])
})

test('分页识别：文字与 rel=next 两种形态', () => {
  const html = `
    <a href="/news/page2">下一页</a>
    <a href="/news/page3" rel="next">3</a>
    <a href="/news/page1">上一页</a>
  `
  const pages = extractPaginationLinks(html, entry)
  assert.deepEqual(pages.map(page => page.url), ['https://example.com/news/page2', 'https://example.com/news/page3'])
})

test('canonical:声明时返回规范地址，未声明返回 null', () => {
  assert.equal(canonicalOf('<link rel="canonical" href="/news/a">', entry), 'https://example.com/news/a')
  assert.equal(canonicalOf('<html><body>无声明</body></html>', entry), null)
})

const detailHtml = `
  <html><head><title>通知</title>
  <meta property="article:published_time" content="2026-11-20T08:00:00Z"></head>
  <body><nav class="breadcrumb"><a>首页</a><span>通知公告</span><a>正文</a></nav>
  <article>
    <h1>标题</h1>${'<p>重要通知内容，包含具体安排和注意事项。</p>'.repeat(40)}
    <table><tr><th>项目</th><th>数值</th></tr><tr><td>人数</td><td>100</td></tr></table>
  </article>
  <a href="/files/report.pdf">附件</a></body></html>
`

test('详情页提取：标题/日期/栏目/表格/附件各就各位', () => {
  const content = extractPageContent(detailHtml, 'https://example.com/news/2026/1.html')
  assert.equal(content.title, '通知')
  assert.equal(content.publishedAt, '2026-11-20T08:00:00.000Z')
  assert.equal(content.section, '首页 / 通知公告')
  assert.equal(content.text.includes('重要通知内容'), true)
  assert.deepEqual(content.tables, [['项目', '数值'], ['人数', '100']])
  assert.deepEqual(content.attachments, ['https://example.com/files/report.pdf'])
  assert.equal(looksLikeDetail(content), true)
})

test('日期提取支持 GOV.UK 首次发布时间元数据', () => {
  const html = '<html><head><meta name="govuk:first-published-at" content="2026-11-30T00:10:06+00:00"></head></html>'
  const content = extractPageContent(html, 'https://www.gov.uk/government/news/example')
  assert.equal(content.publishedAt, '2026-11-30T00:10:06.000Z')
})

test('列表页不被误判为详情页：正文短、无表格附件', () => {
  const listHtml = `<html><body><ul>${'<li><a href="/news/item.html">条目标题</a></li>'.repeat(30)}</ul><a href="/news/2">下一页</a></body></html>`
  const content = extractPageContent(listHtml, entry)
  assert.equal(looksLikeDetail(content), false)
  assert.equal(content.section, '/news')
})

test('正文优先取 article 容器，避免导航噪声', () => {
  const html = `<html><body><header>全局导航 菜单 菜单 菜单</header><article>${'<p>这是正文段落。</p>'.repeat(60)}</article></body></html>`
  const content = extractPageContent(html, 'https://example.com/news/x')
  assert.equal(content.text.includes('这是正文段落'), true)
  assert.equal(content.text.includes('全局导航'), false)
})
