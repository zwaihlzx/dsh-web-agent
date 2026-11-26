import assert from 'node:assert/strict'
import test from 'node:test'
import { Session } from '../src/core/index.ts'
import { sessionView } from '../src/local-session-view.ts'
import { resolveCitation, splitTruncatedTail } from '../src/ui/answer.js'

test('旧 PDF 记录保留回答和原文链接，缺少页码数据时标为未核实', async () => {
  const url = 'https://example.org/guide.pdf'
  const call = { id: 'read', name: 'web_fetch', arguments: { url } }
  const turnId = 'old-turn'
  const output = `[指南 · 第 4 页](${url}#page=4)`
  const session = new Session()
  session.append({ type: 'turn/start', turnId, input: '读指南' })
  session.append({ type: 'tool/start', turnId, step: 1, call })
  session.append({
    type: 'tool/end', turnId, step: 1, call,
    output: JSON.stringify({ url, title: '指南', pdf: true, text: '[PDF 第 4 页]\n旧正文' }),
  })
  session.append({ type: 'turn/end', turnId, output })
  const view = await sessionView({ id: session.id, path: '', events: [...session.snapshot()] })
  const answer = view.messages.at(-1)!
  assert.equal(answer.content, output)
  assert.equal(view.sources[0].url, url)
  assert.equal(view.sources[0].pages, undefined)
  assert.equal(resolveCitation(url, '指南', answer.citations).href, url)
  assert.equal(resolveCitation(url + '#page=4', '指南', answer.citations).note, '页码未核实')
})

test('正文引用只用当轮来源及真实页码，摘要和失败不会冒充正文', () => {
  const pdf = 'https://example.org/guide.pdf'
  const citations = [
    { url: pdf, status: 'read', pages: [2, 4] },
    { url: 'https://example.org/snippet', status: 'snippet' },
    { url: 'https://example.org/failed', status: 'error' },
  ]
  assert.deepEqual(resolveCitation(pdf, '指南 · 第 4 页', citations), { label: '指南 · 第 4 页', href: pdf + '#page=4' })
  assert.equal(resolveCitation(pdf + '#page=9', '指南', citations).note, '页码未核实')
  assert.equal(resolveCitation(pdf + '#page=0', '指南', citations).href, undefined)
  assert.equal(resolveCitation(pdf + '#page=2', '指南 · 第 4 页', citations).href, undefined)
  assert.equal(resolveCitation(pdf, '指南 · 第 4 页和第 9 页', citations).href, undefined)
  assert.equal(resolveCitation('https://example.org/snippet', '摘要', citations).note, '仅摘要')
  assert.equal(resolveCitation('https://example.org/failed', '失败', citations).href, undefined)
  assert.equal(resolveCitation('https://example.org/unknown', '无来源', citations).note, '出处未核实')
  assert.equal(resolveCitation('javascript:alert(1)', '不安全', citations).href, undefined)
})

test('追问可引用此前已读来源及其跳转前地址，PDF 仍只认实际返回的页码', () => {
  const final = 'https://example.org/guide/'
  const requested = 'https://example.org/guide'
  const citations = [
    { url: final, status: 'read', pages: [2], aliases: [requested], earlier: true },
    { url: 'https://example.org/fresh', status: 'read' },
  ]
  assert.deepEqual(resolveCitation(requested, '指南', citations), { label: '指南', href: final, note: '此前已读' })
  assert.deepEqual(resolveCitation(final + '#page=2', '指南', citations), { label: '指南', href: final + '#page=2', note: '此前已读' })
  assert.equal(resolveCitation(final + '#page=3', '指南', citations).note, '页码未核实')
  assert.equal(resolveCitation(final + '#page=3', '指南', citations).href, undefined)
  assert.deepEqual(resolveCitation('https://example.org/fresh', '新资料', citations), { label: '新资料', href: 'https://example.org/fresh' })
})

test('同一入口有歧义时不绑定 PDF，新旧文档各自核验页码', () => {
  const entry = 'https://example.com/manual'
  const oldPdf = 'https://example.com/manual-1999.pdf'
  const newPdf = 'https://example.com/manual-2026.pdf'
  const citations = [
    { url: oldPdf, status: 'read', pages: [1, 4], earlier: true },
    { url: newPdf, status: 'read', pages: [2], earlier: true },
  ]
  assert.deepEqual(resolveCitation(oldPdf + '#page=4', '旧版第 4 页', citations), {
    label: '旧版第 4 页', href: oldPdf + '#page=4', note: '此前已读',
  })
  assert.deepEqual(resolveCitation(newPdf + '#page=2', '新版第 2 页', citations), {
    label: '新版第 2 页', href: newPdf + '#page=2', note: '此前已读',
  })
  const wrongPage = resolveCitation(newPdf + '#page=4', '新版第 4 页', citations)
  assert.equal(wrongPage.href, undefined)
  assert.equal(wrongPage.note, '页码未核实')
  assert.equal(resolveCitation(entry, '歧义入口', citations).note, '出处未核实')
})

test('截断时末尾残缺的链接或 URL 不会成为引用', () => {
  assert.deepEqual(splitTruncatedTail('结论见 [WebAIM](https://webaim.org/techniques/'), { body: '结论见 ', tail: 'WebAIM…' })
  assert.deepEqual(splitTruncatedTail('结论见 [WebAIM'), { body: '结论见 ', tail: 'WebAIM…' })
  assert.deepEqual(splitTruncatedTail('参见 https://webaim.org/tech'), { body: '参见 ', tail: '…' })
  assert.deepEqual(splitTruncatedTail('完整链接 [A](https://a.example/) 之后的半句'), { body: '完整链接 [A](https://a.example/) 之后的半句', tail: '…' })
})
