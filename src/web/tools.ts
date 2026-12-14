import type { AgentTool } from '../core/types.ts'
import type { RawPage } from '../research/types.ts'
import { ToolExecutionError } from '../core/tools/execution-error.ts'
import { extractPage, pagePreview, robotsAllows, type ReadEvidence } from './content.ts'
import { assessContentQuality } from './content-quality.ts'
import { extractPdf } from './pdf.ts'
import { publicUrl, readJsonResponse, readPublicPage, readTextResponse, type HttpReadEvent, type PageResponse } from './http.ts'
import { dedupeResults, duckDuckGoSearch, hostOf, searchCandidateHint, serperSearch, type SearchResult } from './search-results.ts'
import type { WebReadDiagnostic } from './usage.ts'

export const webLimits = { search: 4, read: 5 } as const
const maxRedirects = 3
const readTimeoutMs = 15_000
const searchTimeoutMs = 15_000
const searchRequestLimit = 8
const searchResultLimit = 3
const searchCacheTtlMs = 120_000

type EvidenceRead = ReadEvidence & { savePreview?: (truncated: boolean) => Promise<void> }

export function createWebTools(options: {
  apiKey: string
  searchFetch?: typeof fetch
  readPage?: typeof readPublicPage
  readPdf?: typeof extractPdf
  readTimeoutMs?: number
  onAttempt?: (kind: keyof typeof webLimits) => void
  hasImageCandidates?: (html: string, url: string) => boolean
  onRead?: (raw: RawPage) => void | EvidenceRead | Promise<void | EvidenceRead>
  onDiagnostic?: (diagnostic: WebReadDiagnostic) => void
  limits?: { search: number; read: number }
  allowHosts?: string[]
  renderer?: { allowHosts: string[]; fetch?: typeof fetch; timeoutMs?: number }
  dedupeUnavailable?: boolean
  duckDuckGo?: typeof duckDuckGoSearch
  serperApiKey?: string
  serper?: typeof serperSearch
}): AgentTool[] {
  const searchFetch = options.searchFetch ?? fetch
  const ddgSearch = options.duckDuckGo ?? duckDuckGoSearch
  const readPage = options.readPage ?? readPublicPage
  const readTimeout = options.readTimeoutMs ?? readTimeoutMs
  const limits = options.limits ?? webLimits
  const searchCache = new Map<string, { at: number; value: string }>()
  // Keep confirmed robots rules for this plugin instance; failures stay uncached so a later path can retry.
  const robotsCache = new Map<string, { at: number; page: PageResponse }>()
  const robotsCacheTtlMs = 5 * 60_000
  // Only exact URLs already rejected by robots are short-circuited; other paths still get their own check.
  const disallowedUrls = new Map<string, number>()
  // 参赛入口专用：本题内重复的 robots 无法确认地址短路，避免反复浪费预算（无 TTL、不按域名、不当作明确禁止）。
  const unavailableUrls = new Set<string>()
  // 任务内、具体 URL 的确定性失败复用；不封域，也不缓存超时和瞬时连接错误。
  const failedUrls = new Map<string, { code: string; message: string }>()
  // 记录读取失败的站点，用于「候选都失败时换源重搜」。
  const failedHosts = new Set<string>()
  const robotsTimeout = Math.min(5_000, readTimeout)
  let searches = 0
  let pages = 0
  const renderer = options.renderer
  let renderUsed = false
  return [{
    name: 'web_search',
    description: `搜索公开网页，返回最多三条标题、链接和摘要。摘要不代表已读取正文。每轮最多进行 ${limits.search} 次实际搜索；额度用完后不要再调用此工具。问题带明确时间范围或需要最新资料时，用 timeRange 限定结果。`,
    parameters: { type: 'object', properties: { query: { type: 'string', description: '具体的搜索关键词' }, timeRange: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: '可选，限定结果时间范围：day=近一天、week=近一周、month=近一月、year=近一年。问题带明确时间范围或需要最新资料时使用。' } }, required: ['query'], additionalProperties: false },
    async execute(args, context) {
      if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 500) {
        throw new Error('query 必须是 1–500 字符的非空字符串')
      }
      if (!options.apiKey.trim() && !options.serperApiKey?.trim()) throw new Error('缺少 TAVILY_API_KEY 或 SERPER_API_KEY')
      const query = args.query.trim()
      const timeRange = args.timeRange as string | undefined
      if (timeRange !== undefined && !['day', 'week', 'month', 'year'].includes(timeRange)) {
        throw new Error('timeRange 必须是 day/week/month/year 之一')
      }
      const cacheKey = `${timeRange ?? ''}\u0000${query}`
      const cached = searchCache.get(cacheKey)
      if (cached && Date.now() - cached.at < searchCacheTtlMs) return cached.value
      context.signal.throwIfAborted()
      if (searches >= limits.search) throw new ToolExecutionError('search_limit', `搜索次数已达上限 ${limits.search}`)
      searches++
      options.onAttempt?.('search')
      const candidates = await collectCandidates(query, context.signal, timeRange)
      const value = JSON.stringify({
        query,
        ...(timeRange ? { timeRange } : {}),
        results: dedupeResults(candidates, searchResultLimit).map((result) => {
          const hint = searchCandidateHint(result.url)
          return hint ? { ...result, hint } : result
        }),
      })
      searchCache.set(cacheKey, { at: Date.now(), value })
      return value
    },
  }, {
    name: 'web_fetch',
    description: `读取公开静态网页或 PDF 前八页的可选文字。返回最终来源 URL、标题、正文、截断标记，以及 HTML 中少量带文字的同站链接。同一次读取最多跟随 ${maxRedirects} 次跳转，只计一次。每轮最多读取 ${limits.read} 次，不执行网页脚本。`,
    parameters: { type: 'object', properties: { url: { type: 'string', description: '完整 http/https 公网网页地址' } }, required: ['url'], additionalProperties: false },
    async execute(args, context) {
      const started = performance.now()
      const diagnostic: WebReadDiagnostic = {
        outcome: 'failed', charged: false, transportSuccess: false, extractionSuccess: false, usable: false,
        physicalRequests: 0, retries: 0, redirects: 0, cacheShortCircuits: 0,
        fallbackAttempts: 0, fallbackSuccess: 0, durationMs: 0, returnedChars: 0, lastStage: 'request',
      }
      let url: URL | undefined
      let timeout: AbortSignal | undefined
      try {
        url = publicUrl(args.url)
        assertHostAllowed(url, options.allowHosts)
        context.signal.throwIfAborted()
        const disallowedAt = disallowedUrls.get(url.href)
        if (disallowedAt !== undefined && Date.now() - disallowedAt < robotsCacheTtlMs) {
          diagnostic.cacheShortCircuits++
          throw new ToolExecutionError('site_blocked', 'robots.txt 已明确禁止该地址，本次不再重复读取')
        }
        if (options.dedupeUnavailable && unavailableUrls.has(url.href)) {
          diagnostic.cacheShortCircuits++
          throw new ToolExecutionError('site_rules_unavailable', '刚才无法确认该地址的 robots 规则，建议换用其他来源，本次不再重复读取')
        }
        const previousFailure = failedUrls.get(url.href)
        if (previousFailure) {
          diagnostic.cacheShortCircuits++
          throw new ToolExecutionError(previousFailure.code, `${previousFailure.message}；本次不再重复读取`)
        }
        if (pages >= limits.read) throw new ToolExecutionError('read_limit', `网页读取次数已达上限 ${limits.read}`)
        pages++
        diagnostic.charged = true
        options.onAttempt?.('read')
        timeout = AbortSignal.timeout(readTimeout)
        const signal = AbortSignal.any([context.signal, timeout])
        const output = await readSource(url, signal, diagnostic)
        diagnostic.outcome = 'success'
        diagnostic.returnedChars = output.length
        diagnostic.lastStage = 'complete'
        return output
      } catch (error) {
        if (timeout?.aborted && !context.signal.aborted) {
          diagnostic.outcome = 'timeout'
          diagnostic.code = 'read_timeout'
          throw new ToolExecutionError('read_timeout', `读取超过 ${readTimeout / 1000} 秒，已停止`)
        }
        if (error instanceof ToolExecutionError) {
          diagnostic.code = error.code
          diagnostic.outcome = blockedReadCodes.has(error.code) ? 'blocked' : rejectedReadCodes.has(error.code) ? 'rejected' : 'failed'
          if (qualityReadCodes.has(error.code)) diagnostic.lastStage = 'quality'
          if (blockedReadCodes.has(error.code) && diagnostic.lastStage === 'request') diagnostic.lastStage = 'robots'
        }
        if (url && diagnostic.charged && error instanceof ToolExecutionError && dedupeReadCodes.has(error.code)) {
          failedUrls.set(url.href, { code: error.code, message: error.message })
        }
        // 统一记录原始请求 URL：跳转后失败也记回原始地址，第二次请求原始地址直接短路。
        if (url && options.dedupeUnavailable && !context.signal.aborted && error instanceof ToolExecutionError && error.code === 'site_rules_unavailable') {
          unavailableUrls.add(url.href)
        }
        if (url && options.dedupeUnavailable && !context.signal.aborted && error instanceof ToolExecutionError &&
          (error.code === 'site_rules_unavailable' || error.code === 'site_blocked')) {
          failedHosts.add(hostOf(url.href))
        }
        throw error
      } finally {
        diagnostic.durationMs = Math.round(performance.now() - started)
        try { options.onDiagnostic?.(diagnostic) } catch { /* 观测回调不得改变工具结果。 */ }
      }
    },
  }]

  // 搜索并组装候选：Tavily 主源；额度用尽或空结果时用 Serper（若配置）补足；仍空则降级 DuckDuckGo。
  async function collectCandidates(query: string, signal: AbortSignal, timeRange?: string): Promise<SearchResult[]> {
    let candidates: SearchResult[] = []
    // Tavily 主源；认证失败直接抛，其余（额度/限流/服务错误）交给后续源兜底。
    try {
      const data = await requestSearch(query, signal, timeRange) as { results?: unknown }
      const items = Array.isArray(data?.results) ? data.results : []
      for (const item of items.slice(0, searchRequestLimit)) {
        if (!item || typeof item !== 'object') continue
        const row = item as Record<string, unknown>
        try {
          const url = publicUrl(row.url).href
          candidates.push({ title: String(row.title ?? '').slice(0, 200), url, snippet: String(row.content ?? '').slice(0, 900) })
        } catch { /* Ignore invalid search URLs; DNS is checked again before fetching. */ }
      }
    } catch (error) {
      if (error instanceof ToolExecutionError && error.code === 'search_auth_failed') throw error
      // 没有 Serper 兜底时，保留原有错误抛出语义（限流/服务不可用/额度）。
      if (!options.serperApiKey?.trim()) throw error
    }
    // Serper 补充源：合并去重，补 Tavily 覆盖不到的中文/B 站内容。
    const serper = options.serper ?? serperSearch
    if (options.serperApiKey?.trim()) {
      try {
        for (const item of await serper(query, options.serperApiKey.trim(), signal)) {
          try {
            candidates.push({ title: item.title, url: publicUrl(item.url).href, snippet: item.snippet })
          } catch { /* ignore invalid URLs */ }
        }
      } catch { /* Serper 失败时保留 Tavily 结果 */ }
    }
    // 仍无候选 → DuckDuckGo 兜底。
    if (candidates.length === 0) {
      for (const item of await ddgSearch(query, signal)) {
        try {
          candidates.push({ title: item.title, url: publicUrl(item.url).href, snippet: item.snippet })
        } catch { /* ignore invalid URLs */ }
      }
      return candidates
    }
    // 已有读失败站点时，把可读的 DDG 候选前置。
    if (options.dedupeUnavailable && failedHosts.size > 0) {
      const ddgCandidates: SearchResult[] = []
      for (const item of await ddgSearch(query, signal)) {
        try {
          const url = publicUrl(item.url).href
          if (!failedHosts.has(hostOf(url))) ddgCandidates.push({ title: item.title, url, snippet: item.snippet })
        } catch { /* ignore invalid URLs */ }
      }
      return [...ddgCandidates, ...candidates]
    }
    return candidates
  }

  async function requestSearch(query: string, signal: AbortSignal, timeRange?: string): Promise<unknown> {
    const combined = AbortSignal.any([signal, AbortSignal.timeout(searchTimeoutMs)])
    const body = JSON.stringify({
      query,
      search_depth: 'basic',
      max_results: searchRequestLimit,
      include_answer: false,
      include_raw_content: false,
      auto_parameters: false,
      ...(timeRange ? { time_range: timeRange } : {}),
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

  async function renderFallback(
    target: URL, requestedUrl: string | undefined, signal: AbortSignal, diagnostic: WebReadDiagnostic,
  ): Promise<string | undefined> {
    if (!renderer || renderUsed || !hostInAllowlist(target.hostname, renderer.allowHosts)) return undefined
    renderUsed = true
    diagnostic.fallbackAttempts++
    const timeout = AbortSignal.timeout(renderer.timeoutMs ?? readTimeout)
    const combined = AbortSignal.any([signal, timeout])
    let raw: RawPage
    try {
      const response = await (renderer.fetch ?? fetch)(`https://r.jina.ai/${target.href}`, {
        headers: { Accept: 'text/markdown' }, redirect: 'error', signal: combined,
      })
      const markdown = await readTextResponse(response, 1_000_000, '渲染')
      const marker = /^Markdown Content:[ \t]*\r?$/m.exec(markdown)
      if (!marker) return undefined
      const header = markdown.slice(0, marker.index)
      const source = /^URL Source:[ \t]*([^\r\n]+)/m.exec(header)?.[1].trim()
      const text = markdown.slice(marker.index + marker[0].length).trim()
      if (!text || !source || publicUrl(source, false).href !== target.href) return undefined
      const title = (/^Title:[ \t]*([^\r\n]*)/m.exec(header)?.[1] ?? '').trim().slice(0, 200)
      raw = { url: target.href, title, text, rendered: true }
    } catch (error) {
      signal.throwIfAborted()
      return undefined
    }
    diagnostic.extractionSuccess = true
    const output = await previewContent({ ...raw, requestedUrl }, raw, diagnostic)
    diagnostic.fallbackSuccess++
    return output
  }

  async function readWithRetry(href: string, signal: AbortSignal, diagnostic: WebReadDiagnostic, kind: 'robots' | 'page'): Promise<PageResponse> {
    const observe = (event: HttpReadEvent) => {
      if (event.phase === 'start') diagnostic.lastStage = event.stage
      if (event.phase === 'end' && event.durationMs !== undefined) {
        diagnostic.stageDurationsMs ??= {}
        diagnostic.stageDurationsMs[event.stage] = (diagnostic.stageDurationsMs[event.stage] ?? 0) + event.durationMs
      }
    }
    const request = () => readPage(href, signal, undefined, observe)
    if (kind === 'page') diagnostic.physicalRequests++
    try {
      return await request()
    } catch (error) {
      if (!isTransientReadError(error)) throw error
      signal.throwIfAborted()
      if (kind === 'page') {
        diagnostic.retries++
        diagnostic.physicalRequests++
      }
      return await request()
    }
  }

  // Follow robots.txt redirects (RFC 9309 §2.3.1.2), including across hosts, up to the same
  // hop budget as page fetches. Each hop is re-validated by readPublicPage.
  async function readRobots(target: URL, signal: AbortSignal, diagnostic: WebReadDiagnostic): Promise<PageResponse> {
    let next = new URL('/robots.txt', target)
    for (let hop = 0; ; hop++) {
      const page = await readWithRetry(next.href, signal, diagnostic, 'robots')
      const redirected = page.status >= 300 && page.status < 400 && page.url !== next.href
      if (!redirected) return page
      if (hop >= maxRedirects) {
        throw new ToolExecutionError('site_rules_unavailable', `robots.txt 跳转超过 ${maxRedirects} 次，无法确认访问规则`)
      }
      try {
        next = publicUrl(page.url)
      } catch {
        throw new ToolExecutionError('site_rules_unavailable', 'robots.txt 跳转到无效地址，无法确认访问规则')
      }
    }
  }

  async function readSource(url: URL, signal: AbortSignal, diagnostic: WebReadDiagnostic): Promise<string> {
    let target = url
    for (let hop = 0; ; hop++) {
      const prefix = hop ? `跳转目标 ${target.href} ` : ''
      const cached = robotsCache.get(target.origin)
      let robots = cached && Date.now() - cached.at < robotsCacheTtlMs ? cached.page : undefined
      if (!robots) {
        const robotsSignal = AbortSignal.any([signal, AbortSignal.timeout(robotsTimeout)])
        try {
          robots = await readRobots(target, robotsSignal, diagnostic)
        } catch (error) {
          if (robotsSignal.aborted && !signal.aborted) {
            throw new ToolExecutionError('site_rules_unavailable', `${prefix}robots.txt 请求超时，无法确认访问规则，停止抓取`)
          }
          if (error instanceof ToolExecutionError) throw error
          throw new ToolExecutionError('site_rules_unavailable',
            `${prefix}robots.txt 读取失败，无法确认访问规则：${error instanceof Error ? error.message : String(error)}`)
        }
        // RFC 9309: a 200 (parseable rules) or any 4xx ("no robots.txt") is a definitive answer
        // and gets cached; 5xx and network failures stay uncached so a later path retries.
        const definitive = robots.status === 200 || (robots.status >= 400 && robots.status < 500)
        if (definitive) robotsCache.set(target.origin, { at: Date.now(), page: robots })
      } else {
        diagnostic.cacheShortCircuits++
      }
      if (robots.status >= 500) {
        throw new ToolExecutionError('site_rules_unavailable', `${prefix}robots.txt 服务器错误（HTTP ${robots.status}），停止抓取`)
      }
      if (robots.status < 400) {
        if (robots.status !== 200) {
          throw new ToolExecutionError('site_rules_unavailable', `${prefix}无法确认 robots.txt 访问规则（HTTP ${robots.status}），停止抓取`)
        }
        if (!robotsAllows(robots.text, target)) {
          disallowedUrls.set(target.href, Date.now())
          throw hop
            ? new ToolExecutionError('redirect_blocked', `${prefix}被 robots.txt 禁止抓取，已停止`)
            : new ToolExecutionError('site_blocked', 'robots.txt 禁止抓取该路径')
        }
      }
      // robots.status in [400, 500): RFC 9309 §2.3.1.3 — no robots.txt, so the page may be fetched.
      let page: PageResponse
      try {
        page = await readWithRetry(target.href, signal, diagnostic, 'page')
        diagnostic.transportSuccess = true
      } catch (error) {
        if (hop && error instanceof ToolExecutionError && error.code === 'address_blocked') {
          throw new ToolExecutionError('redirect_blocked', prefix + error.message)
        }
        if (error instanceof ToolExecutionError || signal.aborted) throw error
        if (isConnectionError(error)) {
          const rendered = await renderFallback(target, target.href === url.href ? undefined : url.href, signal, diagnostic)
          if (rendered) return rendered
          throw new ToolExecutionError('read_failed',
            `连接失败：${error instanceof Error ? error.message : String(error)}`)
        }
        throw error
      }
      if (page.status >= 300 && page.status < 400 && page.url !== target.href) {
        diagnostic.redirects++
        if (hop >= maxRedirects) throw new ToolExecutionError('redirect_limit', `跳转超过 ${maxRedirects} 次，已停止：${page.url}`)
        try {
          target = publicUrl(page.url)
        } catch (error) {
          throw new ToolExecutionError('redirect_blocked', `跳转目标${error instanceof Error ? error.message : '无效'}`)
        }
        assertHostAllowed(target, options.allowHosts)
        continue
      }
      return readContent(page, page.url === url.href ? {} : { requestedUrl: url.href }, signal, diagnostic)
    }
  }

  async function readContent(
    page: PageResponse, requested: { requestedUrl?: string }, signal: AbortSignal, diagnostic: WebReadDiagnostic,
  ): Promise<string> {
    if (page.status < 200 || page.status >= 300) {
      const code = [401, 403].includes(page.status) ? 'access_required'
        : [404, 410].includes(page.status) ? 'source_not_found' : 'http_error'
      throw new ToolExecutionError(code, `网页请求失败：HTTP ${page.status}`)
    }
    if (page.pdf) {
      const extractedPages = await measureExtraction(diagnostic, () =>
        (options.readPdf ?? extractPdf)(page.pdf!, signal).catch((error: unknown) => {
          signal.throwIfAborted()
          const message = error instanceof Error ? error.message : String(error)
          if (/pdftotext|poppler|ENOENT/i.test(message) || (error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            throw new ToolExecutionError('pdf_tool_missing',
              '缺少 pdftotext（Poppler），无法提取 PDF 文字。请安装 Poppler 或换一份文字版资料。')
          }
          throw new ToolExecutionError('pdf_extract_failed', message)
        }))
      if (!extractedPages.length) throw new ToolExecutionError('pdf_no_text', 'PDF 无可提取文字，可能是扫描版')
      diagnostic.extractionSuccess = true
      return previewContent(
        { url: page.url, ...requested, title: '', pages: extractedPages },
        { url: page.url, title: '', text: '', pdf: { pages: extractedPages } },
        diagnostic,
      )
    }
    if (!/^(text\/html|application\/xhtml\+xml|text\/plain)\b/i.test(page.contentType)) {
      throw new ToolExecutionError('unsupported_content_type', '只支持 HTML 或纯文本网页')
    }
    const content = await measureExtraction(diagnostic, () => /^text\/plain\b/i.test(page.contentType)
      ? { title: '', text: page.text.trim() } : extractPage(page.text, page.url))
    diagnostic.extractionSuccess = true
    const hasImageCandidates = options.hasImageCandidates?.(page.text, page.url) ?? false
    if (!content.text && !hasImageCandidates) {
      const rendered = await renderFallback(publicUrl(page.url), requested.requestedUrl, signal, diagnostic)
      if (rendered) return rendered
    }
    return previewContent(
      { url: page.url, ...requested, ...content },
      { url: page.url, title: content.title, text: content.text, html: page.text },
      diagnostic, hasImageCandidates,
    )
  }

  async function previewContent(
    source: Parameters<typeof pagePreview>[0], raw: RawPage, diagnostic: WebReadDiagnostic, allowImageOnly = false,
  ): Promise<string> {
    const text = 'pages' in source ? source.pages.map(page => page.text).join('\n\n') : source.text
    diagnostic.lastStage = 'quality'
    const quality = assessContentQuality({
      url: source.url, requestedUrl: source.requestedUrl, title: source.title, text, html: raw.html, allowImageOnly,
    })
    if (quality.status !== 'valid') throw new ToolExecutionError(quality.code, quality.reason)
    const evidence = await options.onRead?.(raw)
    const preview = pagePreview(source, evidence ?? undefined)
    await evidence?.savePreview?.(preview.truncated)
    diagnostic.usable = Boolean(text.trim())
    return preview.json
  }
}

async function measureExtraction<T>(diagnostic: WebReadDiagnostic, action: () => T | Promise<T>): Promise<T> {
  const started = performance.now()
  diagnostic.lastStage = 'extract'
  try { return await action() } finally {
    diagnostic.stageDurationsMs ??= {}
    diagnostic.stageDurationsMs.extract = (diagnostic.stageDurationsMs.extract ?? 0) + Math.max(0, performance.now() - started)
  }
}

function hostInAllowlist(host: string, allowHosts: string[]): boolean {
  return allowHosts.some(entry => host === entry || host.endsWith(`.${entry}`))
}

const networkErrorCodes = ['ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']
const blockedReadCodes = new Set(['site_blocked', 'site_rules_unavailable', 'address_blocked', 'redirect_blocked', 'host_not_allowed'])
const qualityReadCodes = new Set(['uncertain', 'garbled_text', 'binary_content', 'no_static_text', 'js_shell', 'access_required', 'redirect_mismatch', 'pdf_no_text'])
const rejectedReadCodes = new Set([...qualityReadCodes, 'unsupported_encoding', 'decompression_failed', 'page_too_large', 'unsupported_content_type'])
const dedupeReadCodes = new Set([...rejectedReadCodes, 'source_not_found', 'redirect_limit', 'pdf_tool_missing', 'pdf_extract_failed'])

function assertHostAllowed(url: URL, allowHosts?: string[]): void {
  if (!allowHosts?.length) return
  const host = url.hostname
  if (!allowHosts.some(entry => host === entry || host.endsWith(`.${entry}`))) {
    throw new ToolExecutionError('host_not_allowed', `不在站点白名单：${host}`)
  }
}

function isConnectionError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && networkErrorCodes.includes(code)) return true
  return error instanceof Error && /socket disconnected|socket hang up|TLS connection|Client network socket/i.test(error.message)
}

function isTransientReadError(error: unknown): boolean {
  if (error instanceof ToolExecutionError) return error.code === 'public_dns_unavailable'
  // A reset before the TLS handshake is a site-level refusal; an immediate second attempt just repeats it.
  if (error instanceof Error && /disconnected before secure TLS connection was established/i.test(error.message)) {
    return false
  }
  return isConnectionError(error)
}
