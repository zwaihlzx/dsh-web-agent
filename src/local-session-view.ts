import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { SessionEvent } from './core/types.ts'
import type { SessionRecord } from './core/session/store.ts'
import { collectToolTraces, type ToolTrace } from './core/session/trace.ts'
import { publicUrl } from './web/http.ts'
import { strictQuoteMatchesIn } from './web/quote.ts'
import {
  bareCitationUrl, resolveCitation, snippetMarker, snippetMarkerLengthAt, splitBareCitation, type AnswerCitation,
} from './ui/answer.js'

export const quotedAnswerFormat = 'source-quotes-v1'

type EvidenceBlock = { text: string; page?: number; earlier?: true }
export type AnswerEvidence = { label: string; url: string; quote: string; earlier?: true }
type QuoteCheck = { url: string; status: 'matched' | 'missing' | 'not_found' }

type Source = {
  id: string
  url: string
  title: string
  kind: 'html' | 'pdf'
  status: 'read' | 'snippet' | 'error'
  /** The URL also appeared in search results, even if a later read attempt failed. */
  snippet?: boolean
  excerpt: string
  issue?: { code: string; message: string }
  page?: number
  pages?: number[]
  aliases?: string[]
}

const statusRank = { snippet: 0, error: 1, read: 2 } as const

const readIssueMessages: Record<string, string> = {
  read_limit: '本轮读取次数已用完，这份资料没有尝试读取。下一问可以把这份链接单独发给助手。',
  read_timeout: '网站在 15 秒内没有返回完整内容，读取超时。可以稍后再试，或手动打开原文。',
  page_too_large: '这份资料超过 8 MB 的读取上限，没有读取。可以手动打开原文，或换一个更短的页面。',
  redirect_blocked: '网页跳转到了不允许读取的地址（网站规则禁止或不是公网地址），已停止读取。可以手动打开原文。',
  redirect_limit: '网页连续跳转次数过多，已停止读取。可以手动打开原文，或换一个链接。',
  address_blocked: '这个地址指向非公网地址，助手不会读取。请换一个公开来源。',
  public_dns_unavailable: '本机 DNS 返回代理保留地址，备用公网 DNS 暂时无法查询。可以稍后重试或手动打开原文。',
  site_blocked: '网站不允许助手读取这份资料。可以手动打开原文，或换一个公开来源。',
  site_rules_unavailable: '无法确认网站是否允许读取。可以手动打开原文，或换一个公开来源。',
  source_not_found: '这个地址上的资料不存在或已移除。请核对链接，或换一个来源。',
  http_error: '网站返回 HTTP 错误，未能读取正文。可以稍后重试，或换一个来源。',
  read_failed: '连接失败，助手没能读取这份资料。可以稍后重试，或换一个公开来源。',
  no_static_text: '页面没有可读取的静态正文，可能需要脚本渲染。可以手动打开原文，或换一个来源。',
  unsupported_content_type: '这个地址不是可读取的网页或 PDF。请换一个公开网页。',
  pdf_no_text: '这份 PDF 没有可提取的文字，可能是扫描件。可以换一份带文字的版本。',
  pdf_extract_failed: '这份 PDF 的文字提取失败。可以打开原文阅读，或换一份可读取的版本。',
  pdf_tool_missing: '本机缺少 pdftotext（Poppler），无法提取 PDF 文字。请安装 Poppler，或换一份文字版资料。',
}

function fetchResult(trace: ToolTrace): Record<string, unknown> | undefined {
  if (trace.call.name !== 'web_fetch' || trace.status !== 'done' || !trace.output) return
  try {
    const result = JSON.parse(trace.output)
    return result && typeof result === 'object' && typeof result.url === 'string' && typeof result.text === 'string' ? result : undefined
  } catch { return }
}

function confirmedRedirects(traces: readonly ToolTrace[]): Map<string, string> {
  const targets = new Map<string, string | null>()
  for (const trace of traces) {
    const result = fetchResult(trace)
    if (!result) continue
    try {
      const final = publicUrl(result.url).href
      const requested = publicUrl(result.requestedUrl ?? result.url).href
      const known = targets.get(requested)
      targets.set(requested, known === undefined || known === final ? final : null)
    } catch { continue }
  }
  const aliases = new Map<string, string>()
  for (const [requested, final] of targets) {
    if (final && final !== requested) aliases.set(requested, final)
  }
  return aliases
}

// A custom title lives in a sidecar file next to the JSONL record, keeping the strict event format untouched.
const titleLimit = 60

async function customTitle(record: SessionRecord): Promise<string | undefined> {
  try {
    const text = (await readFile(dirname(record.path) + '/title.txt', 'utf8')).trim()
    return text ? text.slice(0, titleLimit) : undefined
  } catch { return undefined }
}

export async function sessionSummary(record: SessionRecord) {
  const first = record.events.find(event => event.payload.type === 'turn/start')?.payload
  const last = record.events.findLast(event => event.payload.type === 'turn/start' || event.payload.type === 'turn/end')?.payload
  const firstParagraph = last?.type === 'turn/end' ? last.output.trim().split(/\r?\n/).find(line => line.trim() && !/^\s*#/.test(line)) : ''
  const preview = last?.type === 'turn/end'
    ? firstParagraph?.replace(/〔原文[：:][^〕\r\n]*(?:〕|$)/g, '').replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1').replace(/https?:\/\/\S+/g, '').replace(/[*`]/g, '').trim()
    : last?.type === 'turn/start' ? last.input : ''
  return {
    id: record.id,
    title: await customTitle(record) ?? (first?.type === 'turn/start' ? first.input.slice(0, 60) : '新研究'),
    updatedAt: record.events.at(-1)?.time ?? null,
    preview: preview?.slice(0, 120) || '暂无消息',
  }
}

function collectSources(traces: readonly ToolTrace[], aliases = confirmedRedirects(traces)) {
  const sources = new Map<string, Source>()
  const add = (source: Omit<Source, 'id'>, fetchedFrom?: unknown) => {
    let requested: string
    try { requested = publicUrl(source.url).href } catch { return }
    const url = source.status === 'read' ? requested : aliases.get(requested) ?? requested
    const current = sources.get(url)
    const next: Source = current && statusRank[current.status] > statusRank[source.status]
      ? current
      : { ...source, id: url, url, title: source.title || current?.title || url, excerpt: source.excerpt.slice(0, 360) }
    if (source.status === 'snippet' || current?.snippet) next.snippet = true
    if (current && next !== current) {
      if (current.status === 'read' && next.status === 'read') {
        const pages = [...new Set([...current.pages ?? [], ...next.pages ?? []])].sort((left, right) => left - right)
        if (pages.length) Object.assign(next, { page: pages[0], pages })
      }
      if (next.title === url && current.title !== url) next.title = current.title
    }
    const known = new Set(current?.aliases)
    if (requested !== url) known.add(requested)
    if (typeof fetchedFrom === 'string') {
      try {
        const alias = publicUrl(fetchedFrom).href
        if (aliases.get(alias) === url) known.add(alias)
      } catch {}
    }
    if (known.size) next.aliases = [...known]
    sources.set(url, next)
  }
  for (const trace of traces) {
    const { name, arguments: args } = trace.call
    if (name === 'web_fetch' && trace.status === 'error' && typeof args.url === 'string') {
      const code = trace.code ?? 'read_failed'
      const message = Object.hasOwn(readIssueMessages, code)
        ? readIssueMessages[code]
        : '助手没能读取这份资料。可以打开原文，或换一个公开来源。'
      const kind = code === 'pdf_no_text' || code === 'pdf_extract_failed' ? 'pdf' : 'html'
      add({ url: args.url, kind, status: 'error', title: '', excerpt: message, issue: { code, message } })
    }
    if (name === 'web_search' && trace.status === 'done' && trace.output) {
      let result
      try { result = JSON.parse(trace.output) } catch { continue }
      if (!Array.isArray(result?.results)) continue
      for (const item of result.results) {
        if (typeof item?.url !== 'string' || typeof item.snippet !== 'string') continue
        const excerpt = item.snippet.trim()
        if (!excerpt) continue
        add({ url: item.url, kind: 'html', status: 'snippet',
          title: typeof item.title === 'string' ? item.title : '', excerpt })
      }
    }
    if (name === 'crawl_query' && trace.status === 'done' && trace.output) {
      let result
      try { result = JSON.parse(trace.output) } catch {}
      if (Array.isArray(result?.sources)) {
        for (const item of result.sources) {
          if (typeof item?.url !== 'string' || typeof item.text !== 'string' || !item.text.trim()) continue
          add({ url: item.url, kind: 'html', status: 'read', title: typeof item.title === 'string' ? item.title : '', excerpt: item.text })
        }
      } else {
        // The chat plugin returns a human-readable report; fetched sources use an indented URL line.
        const lines = trace.output.split('\n')
        for (const [index, line] of lines.entries()) {
          const match = /^ {2}URL:(\S+)$/.exec(line)
          if (!match) continue
          const title = /^- (.+)$/.exec(lines[index - 1] ?? '')?.[1] ?? ''
          add({ url: match[1], kind: 'html', status: 'read', title, excerpt: '' })
        }
      }
    }
    const result = fetchResult(trace)
    if (result) {
      const text = result.text as string
      const pages = result.pdf === true && Array.isArray(result.pages)
        ? result.pages.filter((page: unknown) => typeof page === 'number' && Number.isInteger(page) && page >= 1 && page <= 8)
        : []
      add({
        url: result.url as string, title: typeof result.title === 'string' ? result.title : '',
        kind: result.pdf === true ? 'pdf' : 'html', status: 'read', excerpt: text,
        ...(pages.length ? { page: pages[0], pages } : {}),
      }, result.requestedUrl)
    }
  }
  return [...sources.values()]
}

function citation({ url, status, pages, aliases, snippet }: Source, earlier = false, includeSnippet = false) {
  return {
    url, status, pages, aliases,
    ...(includeSnippet && snippet && status === 'error' ? { snippet: true as const } : {}),
    ...(earlier ? { earlier: true } : {}),
  }
}

type SessionMessage = {
  id: string
  createdAt: string
  role: 'user' | 'assistant'
  content: string
  citations: ReturnType<typeof citation>[]
  evidence?: AnswerEvidence[]
  failed?: boolean
  truncated?: boolean
}

// Earlier reads stay citable in follow-ups; snippets, failures and later turns never become evidence.
function turnCitations(current: readonly ToolTrace[], earlier: readonly ToolTrace[], includeSnippet = false) {
  const aliases = confirmedRedirects([...earlier, ...current])
  const citations = new Map(collectSources(current, aliases).map(source => [source.url, citation(source, false, includeSnippet)]))
  for (const source of collectSources(earlier, aliases)) {
    if (source.status !== 'read') continue
    const active = citations.get(source.url)
    if (active?.status !== 'read') {
      citations.set(source.url, citation(source, true, includeSnippet))
    } else {
      if (source.pages?.length) active.pages = [...new Set([...source.pages, ...active.pages ?? []])].sort((a, b) => a - b)
      if (source.aliases?.length) active.aliases = [...new Set([...source.aliases, ...active.aliases ?? []])]
    }
  }
  return [...citations.values()]
}

export function turnReadCount(events: readonly SessionEvent[]): number {
  const turnId = events.findLast(event => event.payload.type === 'turn/start')?.payload
  if (turnId?.type !== 'turn/start') return 0
  const traces = collectToolTraces(events).filter(trace => trace.turnId === turnId.turnId)
  return collectSources(traces).filter(source => source.status === 'read').length
}

/** Citations for the latest turn, built from recorded tool traces rather than trusting the answer text. */
function latestCitationTraces(events: readonly SessionEvent[]) {
  const last = events.findLast(event => event.payload.type === 'turn/start')?.payload
  if (last?.type !== 'turn/start') return { current: [], earlier: [] }
  const byTurn = Map.groupBy(collectToolTraces(events), trace => trace.turnId)
  const earlier: ToolTrace[] = []
  for (const event of events) {
    if (event.payload.type === 'turn/start' && event.payload.turnId === last.turnId) break
    if (event.payload.type === 'turn/end') earlier.push(...(byTurn.get(event.payload.turnId) ?? []))
  }
  return { current: byTurn.get(last.turnId) ?? [], earlier }
}

export function citationSnapshot(events: readonly SessionEvent[]): AnswerCitation[] {
  const { current, earlier } = latestCitationTraces(events)
  return turnCitations(current, earlier, true)
}

function evidenceBlocks(traces: readonly ToolTrace[], currentTurn: string | undefined) {
  const sources = new Map<string, EvidenceBlock[]>()
  const paragraphs = (text: string) => text.split(/\n{2,}/).map(text => ({ text }))
  function add(value: unknown, blocks: EvidenceBlock[], earlier: boolean) {
    try {
      const url = publicUrl(value)
      url.hash = ''
      const reads = earlier ? blocks.map(block => ({ ...block, earlier: true as const })) : blocks
      sources.set(url.href, [...sources.get(url.href) ?? [], ...reads])
    } catch { /* Ignore malformed historical tool output. */ }
  }
  for (const trace of traces.toReversed()) {
    const earlier = trace.turnId !== currentTurn
    const fetched = fetchResult(trace)
    if (fetched) {
      const text = fetched.text as string
      const blocks: EvidenceBlock[] = []
      if (fetched.pdf !== true) blocks.push(...paragraphs(text))
      else if (Array.isArray(fetched.pageRanges) && Array.isArray(fetched.pages)) {
        for (const range of fetched.pageRanges) {
          const { page, start, end } = range ?? {}
          if (Number.isSafeInteger(page) && fetched.pages.includes(page) && page > 0 &&
            Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < end && end <= text.length) {
            blocks.push({ page, text: text.slice(start, end) })
          }
        }
      }
      add(fetched.url, blocks, earlier)
    }
    if (trace.status !== 'done' || trace.call.name !== 'crawl_query' || !trace.output) continue
    try {
      const result = JSON.parse(trace.output)
      if (!Array.isArray(result?.sources)) continue
      for (const source of result.sources) {
        if (typeof source?.text === 'string') add(source.url, paragraphs(source.text), earlier)
      }
    } catch { /* Older crawl traces may contain display text only. */ }
  }
  return sources
}

function verifyQuote(href: string, quote: string, sources: ReadonlyMap<string, EvidenceBlock[]>) {
  const url = new URL(href)
  const page = /^#page=([1-9]\d*)$/i.exec(url.hash)?.[1]
  url.hash = ''
  const blocks = sources.get(url.href) ?? []
  const block = blocks.find(item => (!page || item.page === Number(page)) && strictQuoteMatchesIn(item.text, quote))
  if (!block) return
  const earlier = block.earlier && blocks.some(item => !item.earlier) ? true as const : undefined
  return { href: block.page ? `${url.href}#page=${block.page}` : href, earlier }
}

export type CitationAuditStatus = 'read' | 'snippet' | 'snippet-unlabeled' | 'error' | 'unknown' | 'page_invalid' | 'quote_missing' | 'quote_not_found'

export interface CitationAuditEntry {
  label: string
  url: string
  status: CitationAuditStatus
}

const quoteMarker = /^[ \t]*〔原文[：:]([^\r\n〕]*)(〕|(?=\r?\n|$))/
const leadingNote = /^[ \t]*(?:（[^）\n]*）|\([^)\n]*\))[ \t]*/
const citationToken = new RegExp([
  '`([^`\\n]+)`',
  '(\\[)?\\[([^\\]\\n]+)\\]\\((https?://[^\\s)]+)\\)(\\])?',
  '<(https?://[^\\s<>]+)>',
  `((?<!\\]\\()${bareCitationUrl.source})`,
].join('|'), 'g')

function cleanPageLabel(label: string, value: string): string {
  const cleaned = label
    .replace(/\s*[·・|｜]\s*第\s*\d+\s*页/g, '')
    .replace(/\s*第\s*\d+\s*页/g, '')
    .trim()
  if (cleaned) return cleaned
  try { return new URL(value).hostname.replace(/^www\./, '') } catch { return label }
}

function withNote(label: string, note: string): string {
  return label.endsWith(`（${note}）`) || label.endsWith(`(${note})`) ? label : `${label}（${note}）`
}

function hasSnippetRecord(value: string, citations: readonly AnswerCitation[]): boolean {
  try {
    const url = new URL(value)
    url.hash = ''
    return citations.some(item => item.snippet === true && (item.url === url.href || item.aliases?.includes(url.href)))
  } catch { return false }
}

function citationStatus(
  resolved: ReturnType<typeof resolveCitation>, marked: boolean, value: string, citations: readonly AnswerCitation[],
): CitationAuditStatus {
  if (resolved.href && resolved.note !== '仅摘要') return 'read'
  if (resolved.href) return marked ? 'snippet' : 'snippet-unlabeled'
  if (resolved.note === '页码未核实') return 'page_invalid'
  if (resolved.note === '读取失败') return marked && hasSnippetRecord(value, citations) ? 'snippet' : 'error'
  return 'unknown'
}

/**
 * Check every link in an answer against the recorded reads.
 * A snippet only counts as labelled evidence when the exact marker follows that citation,
 * so one marker cannot cover a second unlabelled snippet in the same paragraph.
 * A failed read that also appeared in search results may still be cited as a labelled snippet.
 */
export function auditAnswerCitations(answer: string, citations: readonly AnswerCitation[]): CitationAuditEntry[] {
  const entries: CitationAuditEntry[] = []
  let offset = 0
  for (const match of answer.matchAll(citationToken)) {
    const [token, code, , label, link, , bracketed, bare] = match
    if (code || match.index < offset) continue
    const value = bare ? splitBareCitation(bare)[0] : link ?? bracketed
    if (!value) continue
    const resolved = resolveCitation(value, label, citations)
    const end = match.index + token.length
    const markerLength = snippetMarkerLengthAt(answer, end)
    const marked = markerLength > 0
    offset = end + markerLength
    offset += quoteMarker.exec(answer.slice(offset))?.[0].length ?? 0
    entries.push({ label: resolved.label, url: value, status: citationStatus(resolved, marked, value, citations) })
  }
  return entries
}

/**
 * Rewrite an answer so every citation shows what the recorded evidence supports.
 * Verified reads keep their links, snippets gain the exact marker, and failed or unknown
 * sources lose the link. Stale snippet markers are removed when a citation is downgraded.
 */
function rewriteCitations(answer: string, citations: readonly AnswerCitation[], quotePolicy?: {
  sources: ReadonlyMap<string, EvidenceBlock[]>
  required: boolean
}) {
  let output = ''
  let offset = 0
  const evidence: AnswerEvidence[] = []
  const quoteChecks: QuoteCheck[] = []
  const citationAudit: CitationAuditEntry[] = []
  for (const match of answer.matchAll(citationToken)) {
    const [token, code, open, label, link, close, bracketed, bare] = match
    if (code) continue
    const index = match.index ?? 0
    if (index < offset) continue
    const [value, tail] = bare ? splitBareCitation(bare) : [link ?? bracketed, '']
    if (!value) continue
    const end = index + token.length
    const resolved = resolveCitation(value, label, citations)
    const sourceLabel = resolved.label || label || value
    output += answer.slice(offset, index)
    const snippetLength = snippetMarkerLengthAt(answer, end)
    const audit = { label: sourceLabel, url: value, status: citationStatus(resolved, snippetLength > 0, value, citations) }
    citationAudit.push(audit)
    offset = end + snippetLength
    const leading = quotePolicy ? leadingNote.exec(answer.slice(offset))?.[0] ?? '' : ''
    const marker = quotePolicy ? quoteMarker.exec(answer.slice(offset + leading.length)) : null
    offset += leading.length + (marker?.[0].length ?? 0)
    if (resolved.href && resolved.note !== '仅摘要' && quotePolicy && (quotePolicy.required || marker)) {
      const quote = marker?.[2] === '〕' ? marker[1].trim() : ''
      const verified = quote && link ? verifyQuote(resolved.href, quote, quotePolicy.sources) : undefined
      quoteChecks.push({ url: resolved.href, status: verified ? 'matched' : marker ? 'not_found' : 'missing' })
      if (!verified) {
        audit.status = marker ? 'quote_not_found' : 'quote_missing'
        output += `${withNote(sourceLabel, '引文未核实')}${leading}${tail}`
        continue
      }
      const { href, earlier } = verified
      if (!evidence.some(item => item.url === href && item.quote === quote)) {
        evidence.push({ label: sourceLabel, url: href, quote, ...(earlier ? { earlier } : {}) })
      }
      output += `[${sourceLabel}](${href})${leading}${tail}`
      continue
    }
    if (resolved.href) {
      const body = link && label !== sourceLabel
        ? `${open ?? ''}[${sourceLabel}](${link})${close ?? ''}`
        : bare ? value : token
      const note = resolved.note === '仅摘要' ? `（${snippetMarker}）` : ''
      output += `${body}${note}${tail}`
      continue
    }
    const note = resolved.note === '读取失败' && hasSnippetRecord(value, citations)
      ? snippetMarker
      : resolved.note ?? '出处未核实'
    const base = note === '页码未核实' ? cleanPageLabel(label || sourceLabel, value) : sourceLabel
    output += `${withNote(base, note)}${tail}`
  }
  return { answer: output + answer.slice(offset), evidence, quoteChecks, citationAudit }
}

export function enforceCitationLabels(answer: string, citations: readonly AnswerCitation[]): string {
  return rewriteCitations(answer, citations).answer
}

function inspectTurnAnswer(answer: string, current: readonly ToolTrace[], earlier: readonly ToolTrace[], required: boolean) {
  const citations = turnCitations(current, earlier, true)
  const quotePolicy = required || answer.includes('〔原文')
    ? { sources: evidenceBlocks([...earlier, ...current], current[0]?.turnId), required }
    : undefined
  return { ...rewriteCitations(answer, citations, quotePolicy), citations }
}

export function inspectAnswerEvidence(answer: string, events: readonly SessionEvent[]) {
  const { current, earlier } = latestCitationTraces(events)
  return inspectTurnAnswer(answer, current, earlier, true)
}

export function formatAnswerEvidence(evidence: readonly AnswerEvidence[]): string {
  if (!evidence.length) return ''
  const escape = (text: string) => text.replace(/[\\`*_[\]<>~]/g, '\\$&')
  return ['### 原文证据', '', ...evidence.map(item =>
    `- [${escape(item.label)}](<${item.url}>)${item.earlier ? '（此前读取）' : ''}\n  > ${escape(item.quote)}`,
  )].join('\n')
}

const auditLabels: Record<CitationAuditStatus, string> = {  read: '已读',
  snippet: '仅摘要',
  'snippet-unlabeled': '未标注仅摘要',
  error: '读取失败',
  unknown: '出处未核实',
  page_invalid: '页码未核实',
  quote_missing: '缺少原文引文',
  quote_not_found: '原文引文未匹配',
}

export function formatCitationAudit(entries: readonly CitationAuditEntry[]): string {
  if (!entries.length) return ''
  const count = (status: CitationAuditStatus) => entries.filter(entry => entry.status === status).length
  const problems = entries.filter(entry => entry.status !== 'read' && entry.status !== 'snippet')
  const summary = `引用核对：已读 ${count('read')} 条，仅摘要 ${count('snippet')} 条，未通过 ${problems.length} 条`
  if (!problems.length) return summary
  return [summary, '以下引用按未核实处理：',
    ...problems.map(entry => `- ${auditLabels[entry.status]}：${entry.label} ${entry.url}`)].join('\n')
}

export async function sessionView(record: SessionRecord) {
  const traces = collectToolTraces(record.events)
  const byTurn = Map.groupBy(traces, trace => trace.turnId)
  const earlier: ToolTrace[] = []
  const messages: SessionMessage[] = record.events.flatMap(({ seq, time, payload }): SessionMessage[] => {
    const meta = { id: String(seq), createdAt: time }
    if (payload.type === 'turn/start') return [{ ...meta, role: 'user', content: payload.input, citations: [] }]
    if (payload.type === 'turn/error') {
      // A failed turn leaves a visible placeholder, so a reloaded page never shows a question the assistant silently ignored.
      // The raw error can carry upstream details, so only a generic line reaches the page.
      return [{ ...meta, role: 'assistant', content: '本轮没有完成，请重试。如果持续失败，请检查本地服务。', failed: true, citations: [] }]
    }
    if (payload.type !== 'turn/end') return []
    const current = byTurn.get(payload.turnId) ?? []
    const { answer, citations, evidence } = inspectTurnAnswer(payload.output, current, earlier, payload.answerFormat === quotedAnswerFormat)
    earlier.push(...current)
    return [{
      ...meta, role: 'assistant', content: answer, citations,
      ...(evidence.length ? { evidence } : {}),
      ...(payload.truncated ? { truncated: true } : {}),
    }]
  })
  const tools = traces.map(({ call, status, output, error, code }, index) => ({
    id: String(index + 1), name: call.name, arguments: call.arguments,
    status: status === 'done' ? 'success' : status, result: output, error, code,
  }))
  return { ...(await sessionSummary(record)), createdAt: record.events[0]?.time ?? null, messages, sources: collectSources(traces), tools }
}
