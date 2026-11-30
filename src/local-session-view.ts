import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { SessionEvent } from './core/types.ts'
import type { SessionRecord } from './core/session/store.ts'
import { collectToolTraces, type ToolTrace } from './core/session/trace.ts'
import { publicUrl } from './web/http.ts'

type Source = {
  id: string
  url: string
  title: string
  kind: 'html' | 'pdf'
  status: 'read' | 'snippet' | 'error'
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
  page_too_large: '这份资料超过 1 MB 的读取上限，没有读取。可以手动打开原文，或换一个更短的页面。',
  redirect_blocked: '网页跳转到了不允许读取的地址（网站规则禁止或不是公网地址），已停止读取。可以手动打开原文。',
  redirect_limit: '网页连续跳转次数过多，已停止读取。可以手动打开原文，或换一个链接。',
  address_blocked: '这个地址指向非公网地址，助手不会读取。请换一个公开来源。',
  public_dns_unavailable: '本机 DNS 返回代理保留地址，备用公网 DNS 暂时无法查询。可以稍后重试或手动打开原文。',
  site_blocked: '网站不允许助手读取这份资料。可以手动打开原文，或换一个公开来源。',
  site_rules_unavailable: '无法确认网站是否允许读取。可以手动打开原文，或换一个公开来源。',
  source_not_found: '这个地址上的资料不存在或已移除。请核对链接，或换一个来源。',
  pdf_no_text: '这份 PDF 没有可提取的文字，可能是扫描件。可以换一份带文字的版本。',
  pdf_extract_failed: '这份 PDF 的文字提取失败。可以打开原文阅读，或换一份可读取的版本。',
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
    ? firstParagraph?.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1').replace(/https?:\/\/\S+/g, '').replace(/[*`]/g, '').trim()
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
        if (typeof item?.url !== 'string') continue
        add({ url: item.url, kind: 'html', status: 'snippet',
          title: typeof item.title === 'string' ? item.title : '', excerpt: typeof item.snippet === 'string' ? item.snippet : '' })
      }
    }
    if (name === 'crawl_query' && trace.status === 'done' && trace.output) {
      let result
      try { result = JSON.parse(trace.output) } catch { continue }
      if (!Array.isArray(result?.sources)) continue
      for (const item of result.sources) {
        if (typeof item?.url !== 'string' || typeof item.text !== 'string' || !item.text.trim()) continue
        add({ url: item.url, kind: 'html', status: 'read', title: typeof item.title === 'string' ? item.title : '', excerpt: item.text })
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

function citation({ url, status, pages, aliases }: Source, earlier = false) {
  return { url, status, pages, aliases, ...(earlier ? { earlier: true } : {}) }
}

type SessionMessage = {
  id: string
  createdAt: string
  role: 'user' | 'assistant'
  content: string
  citations: ReturnType<typeof citation>[]
  failed?: boolean
  truncated?: boolean
}

// Earlier reads stay citable in follow-ups; snippets, failures and later turns never become evidence.
function turnCitations(current: readonly ToolTrace[], earlier: readonly ToolTrace[]) {
  const aliases = confirmedRedirects([...earlier, ...current])
  const citations = new Map(collectSources(current, aliases).map(source => [source.url, citation(source)]))
  for (const source of collectSources(earlier, aliases)) {
    if (source.status === 'read' && citations.get(source.url)?.status !== 'read') citations.set(source.url, citation(source, true))
  }
  return [...citations.values()]
}

export function turnReadCount(events: readonly SessionEvent[]): number {
  const turnId = events.findLast(event => event.payload.type === 'turn/start')?.payload
  if (turnId?.type !== 'turn/start') return 0
  const traces = collectToolTraces(events).filter(trace => trace.turnId === turnId.turnId)
  return collectSources(traces).filter(source => source.status === 'read').length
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
    const citations = turnCitations(current, earlier)
    earlier.push(...current)
    return [{ ...meta, role: 'assistant', content: payload.output, citations, ...(payload.truncated ? { truncated: true } : {}) }]
  })
  const tools = traces.map(({ call, status, output, error, code }, index) => ({
    id: String(index + 1), name: call.name, arguments: call.arguments,
    status: status === 'done' ? 'success' : status, result: output, error, code,
  }))
  return { ...(await sessionSummary(record)), createdAt: record.events[0]?.time ?? null, messages, sources: collectSources(traces), tools }
}
