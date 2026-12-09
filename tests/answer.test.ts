import assert from 'node:assert/strict'
import test from 'node:test'
import { Session } from '../src/core/index.ts'
import { auditAnswerCitations, citationSnapshot, enforceCitationLabels, formatCitationAudit, inspectAnswerEvidence, quotedAnswerFormat, sessionView } from '../src/local-session-view.ts'
import { resolveCitation, splitTruncatedTail, type AnswerCitation } from '../src/ui/answer.js'
import { pageJson } from '../src/web/content.ts'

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
  ] satisfies AnswerCitation[]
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
  ] satisfies AnswerCitation[]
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
  ] satisfies AnswerCitation[]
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

test('裸链接的摘要标识只写一次，并保留 URL 自身的括号', () => {
  const url = 'https://example.org/wiki/Guide_(example)'
  const citations = [{ url, status: 'snippet' as const }]
  const expected = `查阅 ${url}（仅据搜索摘要）。`
  assert.equal(enforceCitationLabels(`查阅 ${url}。`, citations), expected)
  assert.equal(enforceCitationLabels(expected, citations), expected)
  assert.equal(enforceCitationLabels(`查阅 ${url}(仅据搜索摘要)。`, citations), expected)
  assert.deepEqual(auditAnswerCitations(expected, citations), [
    { label: 'example.org', url, status: 'snippet' },
  ])
  const parenthetical = `参见 (${url})。`
  assert.equal(enforceCitationLabels(parenthetical, citations), `参见 (${url}（仅据搜索摘要）)。`)
})

test('引用标签和链接后的重复摘要标识会合并', () => {
  const url = 'https://example.org/snippet'
  const citations = [{ url, status: 'snippet' as const }]
  const answer = `[来源（仅据搜索摘要）](${url})（仅据搜索摘要）(仅据搜索摘要)。`
  const expected = `[来源](${url})（仅据搜索摘要）。`
  assert.equal(enforceCitationLabels(answer, citations), expected)
  assert.equal(enforceCitationLabels(expected, citations), expected)
})

test('标题和空白摘要只用于发现来源，正文读取失败时不算摘要证据', () => {
  const empty = 'https://example.org/empty'
  const whitespace = 'https://example.org/whitespace'
  const summary = 'https://example.org/summary'
  const titleOnly = 'https://example.org/title'
  const session = new Session()
  const turnId = 'turn-1'
  const search = { id: 'search', name: 'web_search', arguments: { query: '指南' } }
  session.append({ type: 'turn/start', turnId, input: '找指南' })
  session.append({ type: 'tool/start', turnId, step: 1, call: search })
  session.append({
    type: 'tool/end', turnId, step: 1, call: search,
    output: JSON.stringify({ results: [
      { url: empty, title: '有标题', snippet: '' },
      { url: whitespace, title: '有标题', snippet: '  \n ' },
      { url: titleOnly, title: '只有标题' },
      { url: summary, title: '有标题', snippet: ' 有摘要正文。 ' },
    ] }),
  })
  for (const [index, url] of [empty, whitespace, summary].entries()) {
    const step = index + 2
    const call = { id: `fetch-${step}`, name: 'web_fetch', arguments: { url } }
    session.append({ type: 'tool/start', turnId, step, call })
    session.append({ type: 'tool/error', turnId, step, call, code: 'site_blocked', error: '读取失败' })
  }

  const citations = citationSnapshot(session.snapshot())
  const output = `[空](${empty})（仅据搜索摘要）。[空白](${whitespace})。[标题](${titleOnly})。[有摘要](${summary})。`
  assert.equal(enforceCitationLabels(output, citations), '空（读取失败）。空白（读取失败）。标题（出处未核实）。有摘要（仅据搜索摘要）。')
  assert.deepEqual(auditAnswerCitations(output, citations).map(item => item.status), ['error', 'error', 'unknown', 'error'])
  assert.equal(auditAnswerCitations(`[有摘要](${summary})（仅据搜索摘要）`, citations)[0].status, 'snippet')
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

test('第 6 题证据区只展示已读原文，无法定位的传播平台不获引用', async () => {
  const url = 'https://example.org/verified-interview'
  const turnId = 'source-quotes'
  const quote = '发到个人生活圈的微信群中'
  const session = new Session()
  const call = { id: 'interview', name: 'web_fetch', arguments: { url } }
  session.append({ type: 'turn/start', turnId, input: '最早是哪里传起来的？' })
  session.append({ type: 'tool/start', turnId, step: 1, call })
  session.append({ type: 'tool/end', turnId, step: 1, call,
    output: JSON.stringify({ url, title: '采访', text: `当事人说，${quote}。` }) })
  const output = `先在微信群分享，也有人提到朋友圈 [采访](${url})〔原文：${quote}〕。后来朋友圈、微博、小咖秀传播 [传播](${url})〔原文：朋友圈、微博、小咖秀〕。另一个引用 [转述](${url})。`
  session.append({ type: 'turn/end', turnId, output, answerFormat: quotedAnswerFormat })
  const result = inspectAnswerEvidence(output, session.snapshot())
  assert.deepEqual(result.quoteChecks.map(item => item.status), ['matched', 'not_found', 'missing'])
  assert.equal(result.answer, `先在微信群分享，也有人提到朋友圈 [采访](${url})。后来朋友圈、微博、小咖秀传播 传播（引文未核实）。另一个引用 转述（引文未核实）。`)
  assert.deepEqual(result.evidence, [{ label: '采访', url, quote }])
  const view = await sessionView({ id: session.id, path: '', events: [...session.snapshot()] })
  assert.equal(view.messages.at(-1)?.content, result.answer)
  assert.deepEqual(view.messages.at(-1)?.evidence, result.evidence)
})

test('链接与引文之间夹日期说明时仍能定位引文并保留说明', () => {
  const url = 'https://example.org/release'
  const session = new Session()
  const quote = 'shortened the orbit by 32 minutes'
  const call = { id: 'read', name: 'web_fetch', arguments: { url } }
  session.append({ type: 'turn/start', turnId: 't', input: '问' })
  session.append({ type: 'tool/start', turnId: 't', step: 1, call })
  session.append({ type: 'tool/end', turnId: 't', step: 1, call,
    output: JSON.stringify({ url, title: '公告', text: `据报，${quote}。` }) })
  const answer = `[公告](${url})（2022 年 10 月 11 日，RELEASE 22-105）〔原文：${quote}〕`
  session.append({ type: 'turn/end', turnId: 't', output: answer, answerFormat: quotedAnswerFormat })
  const result = inspectAnswerEvidence(answer, session.snapshot())
  assert.deepEqual(result.quoteChecks.map(item => item.status), ['matched'])
  assert.equal(result.answer, `[公告](${url})（2022 年 10 月 11 日，RELEASE 22-105）`)
  assert.deepEqual(result.evidence, [{ label: '公告', url, quote }])
})

test('同一公告更新后可引用两次阅读，引文汇总拒绝跨版本拼接', () => {
  const url = 'https://example.org/notice'
  const session = new Session()
  const read = (turnId: string, text: string) => {
    const call = { id: 'read', name: 'web_fetch', arguments: { url } }
    session.append({ type: 'turn/start', turnId, input: '读公告' })
    session.append({ type: 'tool/start', turnId, step: 1, call })
    session.append({ type: 'tool/end', turnId, step: 1, call, output: pageJson({ url, title: '公告', text }) })
  }
  read('old', '第一版报名截止于 6 月 1 日。')
  session.append({ type: 'turn/end', turnId: 'old', output: '已读取旧版' })
  read('new', '第二版报名截止于 6 月 8 日。')
  const answer = [
    `[旧版](${url})〔原文：第一版报名截止于 6 月 1 日。〕`,
    `[新版](${url})〔原文：第二版报名截止于 6 月 8 日。〕`,
    `[拼接](${url})〔原文：6 月 1 日……6 月 8 日〕`,
  ].join('\n')
  const result = inspectAnswerEvidence(answer, session.snapshot())
  assert.deepEqual(result.quoteChecks.map(item => item.status), ['matched', 'matched', 'not_found'])
  assert.deepEqual(result.evidence.map(item => [item.quote, item.earlier ?? false]), [
    ['第一版报名截止于 6 月 1 日。', true],
    ['第二版报名截止于 6 月 8 日。', false],
  ])
  assert.match(result.answer, /拼接（引文未核实）/)
  assert.match(formatCitationAudit(result.citationAudit), /已读 2 条，仅摘要 0 条，未通过 1 条/)
})

test('引文用省略号连接非连续片段时，逐个片段逐字定位', () => {
  const url = 'https://example.org/bulletin'
  const session = new Session()
  const call = { id: 'read', name: 'web_fetch', arguments: { url } }
  session.append({ type: 'turn/start', turnId: 't', input: '问' })
  session.append({ type: 'tool/start', turnId: 't', step: 1, call })
  session.append({ type: 'tool/end', turnId: 't', step: 1, call,
    output: JSON.stringify({ url, title: '公报',
      text: '全国居民人均可支配收入41314元，比上年增长5.3%。城镇居民54188元。农村居民23119元。\n\n下次公报计划尚未公布。' }) })
  const answer = [
    `[公报](${url})〔原文：全国居民人均可支配收入41314元……城镇居民54188元……农村居民23119元〕`,
    `[倒序](${url})〔原文：农村居民23119元……城镇居民54188元〕`,
    `[跨片段](${url})〔原文：农村居民23119元……下次公报计划尚未公布〕`,
  ].join(' ')
  session.append({ type: 'turn/end', turnId: 't', output: answer, answerFormat: quotedAnswerFormat })
  const result = inspectAnswerEvidence(answer, session.snapshot())
  assert.deepEqual(result.quoteChecks.map(item => item.status), ['matched', 'not_found', 'not_found'])
  assert.equal(result.answer, `[公报](${url}) 倒序（引文未核实） 跨片段（引文未核实）`)
})

test('网页引文保留否定词，完整英文句子可以匹配', () => {
  const url = 'https://example.org/report'
  const session = new Session()
  const call = { id: 'read', name: 'web_fetch', arguments: { url } }
  session.append({ type: 'turn/start', turnId: 't', input: '问' })
  session.append({ type: 'tool/start', turnId: 't', step: 1, call })
  session.append({ type: 'tool/end', turnId: 't', step: 1, call,
    output: JSON.stringify({ url, title: '公报', text: '学校尚未开放报名。 applications are not open' }) })
  const answer = `[公报](${url})〔原文：学校开放报名〕 [英文](${url})〔原文：applications are not open〕`
  session.append({ type: 'turn/end', turnId: 't', output: answer, answerFormat: quotedAnswerFormat })
  const result = inspectAnswerEvidence(answer, session.snapshot())
  assert.deepEqual(result.quoteChecks.map(item => item.status), ['not_found', 'matched'])
  assert.match(result.answer, /公报（引文未核实）/)
  assert.deepEqual(result.evidence, [{ label: '英文', url, quote: 'applications are not open' }])
})

test('全角标点与弯引号不影响引文定位', () => {
  const url = 'https://example.org/space'
  const session = new Session()
  const call = { id: 'read', name: 'web_fetch', arguments: { url } }
  session.append({ type: 'turn/start', turnId: 't', input: '问' })
  session.append({ type: 'tool/start', turnId: 't', step: 1, call })
  session.append({ type: 'tool/end', turnId: 't', step: 1, call,
    output: JSON.stringify({ url, title: '航天', text: '11月3日9时32分，梦天实验舱完成转位，标志着中国空间站“T”字基本构型组装完成。' }) })
  const answer = `[航天](${url})〔原文：11月3日9时32分，梦天实验舱完成转位，标志着中国空间站"T"字基本构型组装完成〕`
  session.append({ type: 'turn/end', turnId: 't', output: answer, answerFormat: quotedAnswerFormat })
  const result = inspectAnswerEvidence(answer, session.snapshot())
  assert.deepEqual(result.quoteChecks.map(item => item.status), ['matched'])
})

test('PDF 引文只能在实际引用的页内匹配，省略页码时按原文定位页码', () => {
  const url = 'https://example.org/guide.pdf'
  const turnId = 'pdf'
  const session = new Session()
  const call = { id: 'pdf', name: 'web_fetch', arguments: { url } }
  session.append({ type: 'turn/start', turnId, input: '指南' })
  session.append({ type: 'tool/start', turnId, step: 1, call })
  session.append({ type: 'tool/end', turnId, step: 1, call,
    output: pageJson({ url, title: 'PDF', pages: [{ page: 1, text: '第一份证据' }, { page: 2, text: '第二份证据' }] }) })
  const answer = `[错页](${url}#page=2)〔原文：第一份证据〕和[匹配](${url})〔原文：第二份证据〕`
  const result = inspectAnswerEvidence(answer, session.snapshot())
  assert.equal(result.answer, `错页（引文未核实）和[匹配](${url}#page=2)`)
  assert.deepEqual(result.evidence, [{ label: '匹配', url: `${url}#page=2`, quote: '第二份证据' }])
})

test('同址 PDF 重新读取后，旧页可引用但新版文字仍受页码限制', () => {
  const url = 'https://example.org/rules.pdf'
  const session = new Session()
  const read = (turnId: string, page: number, text: string) => {
    const call = { id: 'read', name: 'web_fetch', arguments: { url } }
    session.append({ type: 'turn/start', turnId, input: '查规章' })
    session.append({ type: 'tool/start', turnId, step: 1, call })
    session.append({ type: 'tool/end', turnId, step: 1, call,
      output: pageJson({ url, title: '规章', pages: [{ page, text }] }) })
  }
  read('old', 4, '旧版材料。')
  session.append({ type: 'turn/end', turnId: 'old', output: '已读取旧版' })
  read('new', 2, '新版材料。')
  const result = inspectAnswerEvidence(`[旧版](${url}#page=4)〔原文：旧版材料。〕 [错页](${url}#page=4)〔原文：新版材料。〕`, session.snapshot())
  assert.deepEqual(result.quoteChecks.map(item => item.status), ['matched', 'not_found'])
  assert.equal(result.evidence[0]?.url, `${url}#page=4`)
})
