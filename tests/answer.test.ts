import assert from 'node:assert/strict'
import test from 'node:test'
import { Session } from '../src/core/index.ts'
import { auditAnswerCitations, citationSnapshot, enforceCitationLabels, formatCitationAudit, sessionView } from '../src/local-session-view.ts'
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
  assert.equal(answer.content, '指南（页码未核实）')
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

test('引用核对区分已读、已标注摘要、未标注摘要、读取失败、未知地址和错误页码', () => {
  const read = 'https://example.org/read'
  const snippet = 'https://example.org/snippet'
  const failed = 'https://example.org/failed'
  const failedSnippet = 'https://example.org/failed-snippet'
  const citations = [
    { url: read, status: 'read' as const, pages: [2] },
    { url: snippet, status: 'snippet' as const },
    { url: failed, status: 'error' as const },
    { url: failedSnippet, status: 'error' as const, snippet: true },
  ]
  const answer = [
    `已读来源 [已读](${read})。`,
    `摘要来源 [已标注](${snippet})（仅据搜索摘要）。`,
    `未标注摘要 [未标注](${snippet})。`,
    `读取失败 [失败](${failed})，未知 [未知](https://example.org/unknown)。`,
    `失败但搜索有记录 [标记失败](${failedSnippet})（仅据搜索摘要）。`,
    `页码错误 [第 9 页](${read}#page=9)。`,
    `裸链接 ${read}。`,
    '`[代码](https://example.org/code)` 不算引用。',
  ].join('\n\n')
  assert.deepEqual(auditAnswerCitations(answer, citations), [
    { label: '已读', url: read, status: 'read' },
    { label: '已标注', url: snippet, status: 'snippet' },
    { label: '未标注', url: snippet, status: 'snippet-unlabeled' },
    { label: '失败', url: failed, status: 'error' },
    { label: '未知', url: 'https://example.org/unknown', status: 'unknown' },
    { label: '标记失败', url: failedSnippet, status: 'snippet' },
    { label: '第 9 页', url: `${read}#page=9`, status: 'page_invalid' },
    { label: 'example.org', url: read, status: 'read' },
  ])
  const formatted = formatCitationAudit(auditAnswerCitations(answer, citations))
  assert.match(formatted, /已读 2 条，仅摘要 2 条，未通过 4 条/)
  assert.match(formatted, /未标注仅摘要：未标注/)
  assert.match(formatted, /读取失败：失败/)
  assert.match(formatted, /出处未核实：未知/)
  assert.match(formatted, /页码未核实：第 9 页/)
})

test('引用降级覆盖摘要、失败、未知、错误页码和嵌套方括号', () => {
  const read = 'https://example.org/read'
  const snippet = 'https://example.org/snippet'
  const failed = 'https://example.org/failed'
  const failedSnippet = 'https://example.org/failed-snippet'
  const citations = [
    { url: read, status: 'read' as const, pages: [2] },
    { url: snippet, status: 'snippet' as const },
    { url: failed, status: 'error' as const },
    { url: failedSnippet, status: 'error' as const, snippet: true },
  ]
  const answer = [
    `已读 [已读](${read})。`,
    `摘要 [摘要](${snippet})。`,
    `同段 [已读2](${read}) 与 [摘要2](${snippet})（仅据搜索摘要）。`,
    `失败 [失败](${failed})，未知 [未知](https://example.org/unknown)。`,
    `失败但有摘要 [失败摘要](${failedSnippet})（仅据搜索摘要）。`,
    `页码 [指南 · 第 9 页](${read}#page=9)。`,
    `嵌套 [[转载：某文](${snippet})]。`,
    '裸链 https://example.org/unknown2。',
  ].join('\n\n')
  const enforced = enforceCitationLabels(answer, citations)
  assert.equal(enforced, [
    `已读 [已读](${read})。`,
    `摘要 [摘要](${snippet})（仅据搜索摘要）。`,
    `同段 [已读2](${read}) 与 [摘要2](${snippet})（仅据搜索摘要）。`,
    '失败 失败（读取失败），未知 未知（出处未核实）。',
    '失败但有摘要 失败摘要（仅据搜索摘要）。',
    '页码 指南（页码未核实）。',
    `嵌套 [[转载：某文](${snippet})]（仅据搜索摘要）。`,
    '裸链 example.org（出处未核实）。',
  ].join('\n\n'))
  assert.equal(enforceCitationLabels(enforced, citations), enforced)
  assert.deepEqual(new Set(auditAnswerCitations(enforced, citations).map(item => item.status)), new Set(['read', 'snippet']))
})

test('摘要标识只覆盖紧邻的引用，不被同段其他引用借用', () => {
  const read = 'https://example.org/read'
  const snippet = 'https://example.org/snippet'
  const citations = [
    { url: read, status: 'read' as const },
    { url: snippet, status: 'snippet' as const },
  ]
  const answer = [
    `正文 [正文](${read}) 与 [摘要一](${snippet})，[摘要二](${snippet})（仅据搜索摘要）。`,
    `嵌套 [[转载](${snippet})]（仅据搜索摘要）。`,
  ].join('\n\n')
  assert.deepEqual(auditAnswerCitations(answer, citations), [
    { label: '正文', url: read, status: 'read' },
    { label: '摘要一', url: snippet, status: 'snippet-unlabeled' },
    { label: '摘要二', url: snippet, status: 'snippet' },
    { label: '转载', url: snippet, status: 'snippet' },
  ])
})

test('引用快照只取最后一轮，跳转别名绑定实际读取地址并保留此前已读', () => {
  const requested = 'https://example.org/old'
  const final = 'https://example.org/new'
  const earlier = 'https://example.org/earlier'
  const session = new Session()
  const first = 'turn-1'
  session.append({ type: 'turn/start', turnId: first, input: '第一问' })
  session.append({ type: 'tool/start', turnId: first, step: 1, call: { id: 'a', name: 'web_fetch', arguments: { url: earlier } } })
  session.append({
    type: 'tool/end', turnId: first, step: 1, call: { id: 'a', name: 'web_fetch', arguments: { url: earlier } },
    output: JSON.stringify({ url: earlier, title: '旧资料', text: '旧正文' }),
  })
  session.append({ type: 'turn/end', turnId: first, output: '第一轮回答' })

  const second = 'turn-2'
  session.append({ type: 'turn/start', turnId: second, input: '第二问' })
  session.append({ type: 'tool/start', turnId: second, step: 1, call: { id: 'b', name: 'web_fetch', arguments: { url: requested } } })
  session.append({
    type: 'tool/end', turnId: second, step: 1, call: { id: 'b', name: 'web_fetch', arguments: { url: requested } },
    output: JSON.stringify({ url: final, requestedUrl: requested, title: '新资料', text: '新正文' }),
  })
  const answer = `[新资料](${requested}) 与 [旧资料](${earlier})`
  session.append({ type: 'turn/end', turnId: second, output: answer })

  const citations = citationSnapshot([...session.snapshot()])
  assert.deepEqual(citations.map(item => [item.url, item.status, item.earlier ?? false]), [
    [final, 'read', false],
    [earlier, 'read', true],
  ])
  assert.deepEqual(auditAnswerCitations(answer, citations), [
    { label: '新资料', url: requested, status: 'read' },
    { label: '旧资料', url: earlier, status: 'read' },
  ])
})
