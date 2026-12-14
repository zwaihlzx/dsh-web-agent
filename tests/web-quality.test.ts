import assert from 'node:assert/strict'
import test from 'node:test'
import { createWebTools } from '../src/web/tools.ts'
import type { WebReadDiagnostic } from '../src/web/usage.ts'

const pageUrl = 'https://example.com/report/2026'
const context = () => ({ signal: new AbortController().signal })
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected
const garbled = '正文' + String.fromCharCode(0xfffd).repeat(40) + '尾部'

test('乱码与二进制在证据保存和预览之前被拒绝，并保留传输提取诊断', async () => {
  for (const [text, expected] of [[garbled, 'garbled_text'], ['abc' + String.fromCharCode(0) + 'def', 'binary_content']] as const) {
    let evidenceReads = 0
    const diagnostics: WebReadDiagnostic[] = []
    const [, fetchPage] = createWebTools({
      apiKey: 'fixture', onRead() { evidenceReads++ }, onDiagnostic: value => diagnostics.push(value),
      readPage: async url => url.endsWith('/robots.txt')
        ? { url, status: 404, contentType: '', text: '' }
        : { url, status: 200, contentType: 'text/html', text: `<main>${text}</main>` },
    })
    await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), (error: Error & { code?: string }) => {
      assert.equal(error.code, expected)
      assert.ok(error.message.length < 200)
      return true
    })
    assert.equal(evidenceReads, 0)
    assert.equal(diagnostics[0].outcome, 'rejected')
    assert.equal(diagnostics[0].transportSuccess, true)
    assert.equal(diagnostics[0].extractionSuccess, true)
    assert.equal(diagnostics[0].usable, false)
    assert.equal(diagnostics[0].returnedChars, 0)
  }
})

test('同一任务相同 URL 的确定性质量失败在扣额和物理请求前短路', async () => {
  let attempts = 0
  let pageCalls = 0
  const diagnostics: WebReadDiagnostic[] = []
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture', onAttempt: () => attempts++, onDiagnostic: value => diagnostics.push(value),
    readPage: async (url) => {
      if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
      pageCalls++
      if (url.endsWith('/good')) return { url, status: 200, contentType: 'text/html', text: '<main>同站另一篇正常公告。</main>' }
      return { url, status: 200, contentType: 'text/html', text: `<main>${garbled}</main>` }
    },
  })
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), code('garbled_text'))
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), code('garbled_text'))
  assert.equal(attempts, 1)
  assert.equal(pageCalls, 1)
  assert.equal(diagnostics.length, 2)
  assert.equal(diagnostics[1].charged, false)
  assert.equal(diagnostics[1].physicalRequests, 0)
  assert.equal(diagnostics[1].cacheShortCircuits, 1)
  const other = JSON.parse(await fetchPage.execute({ url: 'https://example.com/good' }, context()))
  assert.equal(other.text, '同站另一篇正常公告。')
  assert.equal(attempts, 2)
  assert.equal(pageCalls, 2)
})

test('空页与动态应用空壳使用不同工具错误，均不保存正文证据', async () => {
  for (const [html, expected] of [
    ['<script>window.fixture = true</script>', 'no_static_text'],
    ['<div id="root"></div><script src="/app.js"></script>', 'js_shell'],
  ] as const) {
    let evidenceReads = 0
    const [, fetchPage] = createWebTools({
      apiKey: 'fixture', onRead() { evidenceReads++ },
      readPage: async url => url.endsWith('/robots.txt')
        ? { url, status: 404, contentType: '', text: '' }
        : { url, status: 200, contentType: 'text/html', text: html },
    })
    await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), code(expected))
    assert.equal(evidenceReads, 0)
  }
})

test('HTTP 权限状态与公开状态登录墙均为 access_required，不进入备用读取', async () => {
  for (const status of [401, 403]) {
    const [, fetchPage] = createWebTools({ apiKey: 'fixture', readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status, contentType: 'text/html', text: 'denied' } })
    await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), code('access_required'))
  }
  let fallbackCalls = 0
  let evidenceReads = 0
  const [, loginWall] = createWebTools({
    apiKey: 'fixture', onRead() { evidenceReads++ },
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'text/html', text: '<p>请登录后继续访问。</p>' },
    renderer: { allowHosts: ['example.com'], fetch: async () => { fallbackCalls++; return new Response('unused') } },
  })
  await assert.rejects(loginWall.execute({ url: pageUrl }, context()), code('access_required'))
  assert.equal(fallbackCalls, 0)
  assert.equal(evidenceReads, 0)
})

test('正常跨域落地可读，明显无关导航落地页不能成为证据', async () => {
  const links = Array.from({ length: 8 }, (_, index) => `<a href="/channel/${index}">频道 ${index}</a>`).join('')
  const pages: Record<string, string> = {
    'https://archive.example.org/': '<main><p>迁移后的正式公告正文。</p></main>',
    'https://portal.example.net/': `<nav>${links}</nav><p>欢迎访问综合导航，请选择频道。</p>`,
  }
  const readPage = async (url: string) => {
    if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
    if (url === pageUrl) return { url: 'https://archive.example.org/', status: 302, contentType: '', text: '' }
    return { url, status: 200, contentType: 'text/html', text: pages[url] ?? '' }
  }
  const [, normal] = createWebTools({ apiKey: 'fixture', readPage })
  const result = JSON.parse(await normal.execute({ url: pageUrl }, context()))
  assert.equal(result.text, '迁移后的正式公告正文。')

  const [, mismatch] = createWebTools({ apiKey: 'fixture', readPage: async (url: string) => {
    if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
    if (url === pageUrl) return { url: 'https://portal.example.net/', status: 302, contentType: '', text: '' }
    return { url, status: 200, contentType: 'text/html', text: pages[url] ?? '' }
  } })
  await assert.rejects(mismatch.execute({ url: pageUrl }, context()), code('redirect_mismatch'))
})

test('图片候选页保留既有快照路径，但不计为有效文字正文', async () => {
  const diagnostics: WebReadDiagnostic[] = []
  let evidenceReads = 0
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture', hasImageCandidates: () => true,
    onRead() { evidenceReads++ }, onDiagnostic: value => diagnostics.push(value),
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'text/html', text: '<html><body><img src="/chart.png"></body></html>' },
  })
  const result = JSON.parse(await fetchPage.execute({ url: pageUrl }, context()))
  assert.equal(result.text, '')
  assert.equal(evidenceReads, 1)
  assert.equal(diagnostics[0].outcome, 'success')
  assert.equal(diagnostics[0].usable, false)
})

test('PDF 与已有渲染备用结果也必须通过同一文字质量门', async () => {
  let pdfEvidence = 0
  const [, pdf] = createWebTools({
    apiKey: 'fixture', onRead() { pdfEvidence++ }, readPdf: async () => [{ page: 1, text: garbled }],
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'application/pdf', text: '', pdf: Buffer.from('fixture') },
  })
  await assert.rejects(pdf.execute({ url: pageUrl }, context()), code('garbled_text'))
  assert.equal(pdfEvidence, 0)

  const diagnostics: WebReadDiagnostic[] = []
  let renderedEvidence = 0
  const [, rendered] = createWebTools({
    apiKey: 'fixture', onRead() { renderedEvidence++ }, onDiagnostic: value => diagnostics.push(value),
    readPage: async (url) => {
      if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
      throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })
    },
    renderer: {
      allowHosts: ['example.com'],
      fetch: async () => new Response(`Title: 坏正文\nURL Source: ${pageUrl}\n\nMarkdown Content:\n${garbled}`),
    },
  })
  await assert.rejects(rendered.execute({ url: pageUrl }, context()), code('garbled_text'))
  assert.equal(renderedEvidence, 0)
  assert.equal(diagnostics[0].fallbackAttempts, 1)
  assert.equal(diagnostics[0].fallbackSuccess, 0)
})

test('robots 明确禁止时不读取正文，也不启动已有备用方式', async () => {
  let pageCalls = 0
  let fallbackCalls = 0
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture',
    readPage: async (url) => {
      if (url.endsWith('/robots.txt')) return { url, status: 200, contentType: 'text/plain', text: 'User-agent: *\nDisallow: /' }
      pageCalls++
      return { url, status: 200, contentType: 'text/html', text: '<main>不应读取</main>' }
    },
    renderer: { allowHosts: ['example.com'], fetch: async () => { fallbackCalls++; return new Response('unused') } },
  })
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), code('site_blocked'))
  assert.equal(pageCalls, 0)
  assert.equal(fallbackCalls, 0)
})
