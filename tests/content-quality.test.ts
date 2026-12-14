import assert from 'node:assert/strict'
import test from 'node:test'
import { assessContentQuality } from '../src/web/content-quality.ts'

const page = (overrides: Partial<Parameters<typeof assessContentQuality>[0]> = {}) => ({
  url: 'https://docs.example.test/report/2026',
  title: '独立合成公告',
  text: '本公告用于验证通用正文质量，不对应任何评测题目。',
  html: '<main><p>本公告用于验证通用正文质量，不对应任何评测题目。</p></main>',
  ...overrides,
})

test('严重替换字符与控制字符分别判为乱码和二进制，偶发未知符号不误杀', () => {
  const garbled = assessContentQuality(page({ text: '正文' + String.fromCharCode(0xfffd).repeat(40) + '尾部' }))
  assert.equal(garbled.status, 'rejected')
  assert.equal(garbled.code, 'garbled_text')
  assert.ok(garbled.metrics.replacementRatio > 0.5)
  assert.equal(assessContentQuality(page({ text: '短公告：无法识别的符号 ' + String.fromCharCode(0xfffd) + ' 已保留。' })).status, 'valid')
  assert.equal(assessContentQuality(page({ text: 'abc\u0000def' })).code, 'binary_content')
  assert.equal(assessContentQuality(page({ text: 'abc\u0001\u0002\u0003\u0004def' })).code, 'binary_content')
  assert.equal(assessContentQuality(page({ text: '第一列\t第二列\n第二行\r\n第三行' })).status, 'valid')
})

test('空正文、动态应用空壳和仅有标点分别分类', () => {
  assert.equal(assessContentQuality(page({ text: '', html: '<html><body></body></html>' })).code, 'no_static_text')
  assert.equal(assessContentQuality(page({ text: '', html: '<div id="root"></div><script src="/assets/app.js"></script>' })).code, 'js_shell')
  assert.equal(assessContentQuality(page({ text: 'Loading…', html: '<div id="app">Loading…</div><script type="module" src="/app.js"></script>' })).code, 'js_shell')
  assert.equal(assessContentQuality(page({ text: '', html: '<script>window.answer = 1</script>' })).code, 'no_static_text')
  const uncertain = assessContentQuality(page({ text: '… --- …', html: '<p>… --- …</p>' }))
  assert.equal(uncertain.status, 'uncertain')
  assert.equal(uncertain.code, 'uncertain')
})

test('权限提示结合短文或表单结构识别，正文讨论登录不当作登录墙', () => {
  assert.equal(assessContentQuality(page({ text: '请登录后继续访问。', html: '<p>请登录后继续访问。</p>' })).code, 'access_required')
  assert.equal(assessContentQuality(page({
    text: 'Sign in to continue', html: '<form action="/session"><input type="password"><button>Sign in</button></form>',
  })).code, 'access_required')
  assert.equal(assessContentQuality(page({ text: 'Access denied', html: '<h1>Access denied</h1>' })).code, 'access_required')
  const article = '本文说明登录后继续使用系统的历史设计。\n\n' + '这是架构分析、权限边界和公开操作步骤的正文，包含多个段落与客观解释。'.repeat(8)
  assert.equal(assessContentQuality(page({ text: article, html: `<article><p>${article}</p></article>` })).status, 'valid')
  const shortArticle = '登录后继续使用系统的操作说明如下。\n\n系统先校验公开会话，再展示可用功能；本文仅解释接口设计。'
  const shortHtml = '<article><h1>登录机制说明</h1><p>登录后继续使用系统的操作说明如下。</p><p>系统先校验公开会话，再展示可用功能；本文仅解释接口设计。</p></article>'
  assert.equal(assessContentQuality(page({ text: shortArticle, html: shortHtml })).status, 'valid')
  const technical = '登录与密码输入框是本文讨论的界面元素。\n\n' + '这里解释表单语义、可访问性和安全边界，而不是要求读者登录。'.repeat(6)
  const technicalHtml = `<article><p>${technical}</p><pre>&lt;input type="password"&gt;</pre><input type="password" aria-label="示例"></article>`
  assert.equal(assessContentQuality(page({ text: technical, html: technicalHtml })).status, 'valid')
})

test('短公告、数字单位、公式、表格和多语言正文保持有效', () => {
  const samples = [
    '停水通知：今日 14:00 恢复。',
    '测量结果 3 σ，误差 ±0.02。',
    '∑ xᵢ ≥ 42',
    '项目 数量\n甲 12\n乙 30',
    'A short notice is still useful evidence.',
    '短いお知らせです。',
    'Краткое объявление.',
  ]
  for (const text of samples) assert.equal(assessContentQuality(page({ text, html: `<main>${text}</main>` })).status, 'valid', text)
})

test('正常同源、跨域和移动版跳转不因地址变化被拒绝', () => {
  for (const url of [
    'https://docs.example.test/report/2026/',
    'https://archive.example.org/notices/2026',
    'https://m.docs.example.test/report/2026',
  ]) {
    const result = assessContentQuality(page({ url, requestedUrl: 'https://docs.example.test/report/2026' }))
    assert.equal(result.status, 'valid', url)
  }
})

test('跨域深层链接落到导航首页或域名停放页时判为无关跳转', () => {
  const links = Array.from({ length: 8 }, (_, index) => `<a href="/channel/${index}">频道 ${index}</a>`).join('')
  const landing = assessContentQuality(page({
    url: 'https://portal.example.net/', requestedUrl: 'https://docs.example.test/report/2026',
    title: '综合导航首页', text: '欢迎访问综合导航，请选择频道。',
    html: `<html><body><nav>${links}</nav><p>欢迎访问综合导航，请选择频道。</p></body></html>`,
  }))
  assert.equal(landing.code, 'redirect_mismatch')
  const parked = assessContentQuality(page({
    url: 'https://landing.example.net/', requestedUrl: 'https://docs.example.test/report/2026',
    title: 'Domain for sale', text: 'This domain is for sale.', html: '<main>This domain is for sale.</main>',
  }))
  assert.equal(parked.code, 'redirect_mismatch')
})

test('图片候选页允许进入图片快照路径，但不伪装为文字质量结论', () => {
  const result = assessContentQuality(page({ text: '', html: '<img src="/chart.png">', allowImageOnly: true }))
  assert.equal(result.status, 'valid')
  assert.match(result.reason, /图片/)
})
