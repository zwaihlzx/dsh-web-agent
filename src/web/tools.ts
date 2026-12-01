import type { AgentTool } from '../core/types.ts'
import { ToolExecutionError } from '../core/tools/execution-error.ts'
import { extractPage, pageJson, robotsAllows } from './content.ts'
import { extractPdf } from './pdf.ts'
import { publicUrl, readJsonResponse, readPublicPage, type PageResponse } from './http.ts'
import { dedupeResults, searchCandidateHint, type SearchResult } from './search-results.ts'

export const webLimits = { search: 4, read: 5 } as const
const maxRedirects = 3
const readTimeoutMs = 15_000
const searchTimeoutMs = 15_000
const searchRequestLimit = 8
const searchResultLimit = 3
const searchCacheTtlMs = 120_000

export function createWebTools(options: {
  apiKey: string
  searchFetch?: typeof fetch
  readPage?: typeof readPublicPage
  readPdf?: typeof extractPdf
  readTimeoutMs?: number
  onAttempt?: (kind: keyof typeof webLimits) => void
}): AgentTool[] {
  const searchFetch = options.searchFetch ?? fetch
  const readPage = options.readPage ?? readPublicPage
  const readTimeout = options.readTimeoutMs ?? readTimeoutMs
  const searchCache = new Map<string, { at: number; value: string }>()
  let searches = 0
  let pages = 0
  return [{
    name: 'web_search',
    description: `搜索公开网页，返回最多三条标题、链接和摘要。摘要不代表已读取正文。每轮最多进行 ${webLimits.search} 次实际搜索；额度用完后不要再调用此工具。`,
    parameters: { type: 'object', properties: { query: { type: 'string', description: '具体的搜索关键词' } }, required: ['query'], additionalProperties: false },
    async execute(args, context) {
      if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 500) {
        throw new Error('query 必须是 1–500 字符的非空字符串')
      }
      if (!options.apiKey.trim()) throw new Error('缺少 TAVILY_API_KEY')
      const query = args.query.trim()
      const cached = searchCache.get(query)
      if (cached && Date.now() - cached.at < searchCacheTtlMs) return cached.value
      context.signal.throwIfAborted()
      if (searches >= webLimits.search) throw new ToolExecutionError('search_limit', `搜索次数已达上限 ${webLimits.search}`)
      searches++
      options.onAttempt?.('search')
      const data = await requestSearch(query, context.signal) as { results?: unknown }
      if (!data || !Array.isArray(data.results)) throw new Error('搜索响应缺少 results 数组')
      const candidates: SearchResult[] = []
      for (const item of data.results.slice(0, searchRequestLimit)) {
        if (!item || typeof item !== 'object') continue
        const row = item as Record<string, unknown>
        try {
          const url = publicUrl(row.url).href
          candidates.push({ title: String(row.title ?? '').slice(0, 200), url, snippet: String(row.content ?? '').slice(0, 900) })
        } catch { /* Ignore invalid search URLs; DNS is checked again before fetching. */ }
      }
      const value = JSON.stringify({
        query,
        results: dedupeResults(candidates, searchResultLimit).map((result) => {
          const hint = searchCandidateHint(result.url)
          return hint ? { ...result, hint } : result
        }),
      })
      searchCache.set(query, { at: Date.now(), value })
      return value
    },
  }, {
    name: 'web_fetch',
    description: `读取公开静态网页或 PDF 前八页的可选文字。返回最终来源 URL、标题、正文、截断标记，以及 HTML 中少量带文字的同站链接。同一次读取最多跟随 ${maxRedirects} 次跳转，只计一次。每轮最多读取 ${webLimits.read} 次，不执行网页脚本。`,
    parameters: { type: 'object', properties: { url: { type: 'string', description: '完整 http/https 公网网页地址' } }, required: ['url'], additionalProperties: false },
    async execute(args, context) {
      const url = publicUrl(args.url)
      context.signal.throwIfAborted()
      if (pages >= webLimits.read) throw new ToolExecutionError('read_limit', `网页读取次数已达上限 ${webLimits.read}`)
      pages++
      options.onAttempt?.('read')
      const timeout = AbortSignal.timeout(readTimeout)
      const signal = AbortSignal.any([context.signal, timeout])
      try {
        return await readSource(url, signal)
      } catch (error) {
        if (timeout.aborted && !context.signal.aborted) {
          throw new ToolExecutionError('read_timeout', `读取超过 ${readTimeout / 1000} 秒，已停止`)
        }
        throw error
      }
    },
  }]

  async function requestSearch(query: string, signal: AbortSignal): Promise<unknown> {
    const combined = AbortSignal.any([signal, AbortSignal.timeout(searchTimeoutMs)])
    const body = JSON.stringify({
      query,
      search_depth: 'basic',
      max_results: searchRequestLimit,
      include_answer: false,
      include_raw_content: false,
      auto_parameters: false,
    })
    const send = () => searchFetch('https://api.tavily.com/search', {
      method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
      body,
      signal: combined,
    })
    let response: Response
    try {
      response = await send()
    } catch {
      combined.throwIfAborted()
      response = await send()
    }
    if (response.status >= 500) {
      await response.body?.cancel()
      response = await send()
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel()
      throw new ToolExecutionError('search_auth_failed', `搜索服务认证失败（HTTP ${response.status}）`)
    }
    if (response.status === 429) {
      await response.body?.cancel()
      throw new ToolExecutionError('search_rate_limited', '搜索服务限流（HTTP 429），请稍后重试')
    }
    if (response.status >= 500) {
      await response.body?.cancel()
      throw new ToolExecutionError('search_unavailable', `搜索服务不可用（HTTP ${response.status}）`)
    }
    return await readJsonResponse(response)
  }

  async function readWithRetry(href: string, signal: AbortSignal): Promise<PageResponse> {
    try {
      return await readPage(href, signal)
    } catch (error) {
      if (!isTransientReadError(error)) throw error
      signal.throwIfAborted()
      return await readPage(href, signal)
    }
  }

  async function readSource(url: URL, signal: AbortSignal): Promise<string> {
    const robotsByOrigin = new Map<string, PageResponse>()
    let target = url
    for (let hop = 0; ; hop++) {
      const prefix = hop ? `跳转目标 ${target.href} ` : ''
      let robots = robotsByOrigin.get(target.origin)
      if (!robots) {
        robots = await readWithRetry(new URL('/robots.txt', target).href, signal)
        robotsByOrigin.set(target.origin, robots)
      }
      if (robots.status !== 404 && robots.status !== 410) {
        if (robots.status !== 200 || !/^text\/plain\b/i.test(robots.contentType)) {
          throw new ToolExecutionError('site_rules_unavailable', `${prefix}无法确认 robots.txt 访问规则，停止抓取`)
        }
        if (!robotsAllows(robots.text, target)) {
          throw hop
            ? new ToolExecutionError('redirect_blocked', `${prefix}被 robots.txt 禁止抓取，已停止`)
            : new ToolExecutionError('site_blocked', 'robots.txt 禁止抓取该路径')
        }
      }
      let page: PageResponse
      try {
        page = await readWithRetry(target.href, signal)
      } catch (error) {
        if (hop && error instanceof ToolExecutionError && error.code === 'address_blocked') {
          throw new ToolExecutionError('redirect_blocked', prefix + error.message)
        }
        throw error
      }
      if (page.status >= 300 && page.status < 400 && page.url !== target.href) {
        if (hop >= maxRedirects) throw new ToolExecutionError('redirect_limit', `跳转超过 ${maxRedirects} 次，已停止：${page.url}`)
        try {
          target = publicUrl(page.url)
        } catch (error) {
          throw new ToolExecutionError('redirect_blocked', `跳转目标${error instanceof Error ? error.message : '无效'}`)
        }
        continue
      }
      return readContent(page, page.url === url.href ? {} : { requestedUrl: url.href }, signal)
    }
  }

  async function readContent(page: PageResponse, requested: { requestedUrl?: string }, signal: AbortSignal): Promise<string> {
    if (page.status < 200 || page.status >= 300) {
      const code = page.status === 401 || page.status === 403 ? 'site_blocked' : [404, 410].includes(page.status) ? 'source_not_found' : 'read_failed'
      throw new ToolExecutionError(code, `网页请求失败：HTTP ${page.status}`)
    }
    if (page.pdf) {
      const extractedPages = await (options.readPdf ?? extractPdf)(page.pdf, signal).catch((error: unknown) => {
        signal.throwIfAborted()
        throw new ToolExecutionError('pdf_extract_failed', error instanceof Error ? error.message : 'PDF 文本提取失败')
      })
      if (!extractedPages.length) throw new ToolExecutionError('pdf_no_text', 'PDF 无可提取文字，可能是扫描版')
      return pageJson({ url: page.url, ...requested, title: '', pages: extractedPages })
    }
    if (!/^(text\/html|application\/xhtml\+xml|text\/plain)\b/i.test(page.contentType)) {
      throw new Error('只支持 HTML 或纯文本网页')
    }
    const content = /^text\/plain\b/i.test(page.contentType) ? { title: '', text: page.text.trim() } : extractPage(page.text, page.url)
    if (!content.text) throw new Error('网页没有可读取的静态正文')
    return pageJson({ url: page.url, ...requested, ...content })
  }
}

function isTransientReadError(error: unknown): boolean {
  if (error instanceof ToolExecutionError) return error.code === 'public_dns_unavailable'
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string'
    && ['ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)) {
    return true
  }
  return error instanceof Error && /socket disconnected|socket hang up|TLS connection|Client network socket/i.test(error.message)
}
