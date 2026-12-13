export type SearchResult = { title: string; url: string; snippet: string }

const trackedParams = new Set(['gclid', 'fbclid', 'spm', 'ref_src', 'igshid', 'mc_cid', 'mc_eid', 'from'])
const wikiHost = /(^|\.)wikipedia\.org$/
const searchEngineHost = /(^|\.)(bing|google|baidu|sogou|so|yandex|duckduckgo)\.(com|cn|org|net|ru|co\.uk)$/
const queryParams = new Set(['q', 'wd', 'word', 'query', 'keyword', 'keywords', 'p', 'text'])

// Search-engine result pages and wiki site search have no article body; mark them so the model skips them.
export function searchCandidateHint(raw: string): string | undefined {
  let url: URL
  try { url = new URL(raw) } catch { return }
  const host = url.hostname.toLowerCase()
  let path = url.pathname.toLowerCase()
  try { path = decodeURIComponent(path) } catch { /* Keep the encoded path. */ }
  const params = [...url.searchParams.keys()].map(key => key.toLowerCase())
  if (searchEngineHost.test(host)
    && (/\/(search|s)(\/|$)/.test(path) || params.some(key => queryParams.has(key)))) {
    return '搜索引擎结果页'
  }
  if ((/\/index\.php$/.test(path) && params.includes('search'))
    || /\/wiki\/special:(search|搜索)/.test(path)) {
    return '站内搜索页'
  }
  return undefined
}

export function searchResultKey(raw: string): string {
  const url = new URL(raw)
  const host = url.hostname.toLowerCase().replace(/^www\./, '')
  const path = languageNeutralPath(host, url.pathname)
  const params = [...url.searchParams]
    .filter(([key, value]) => value !== '' && !/^utm_/i.test(key) && !trackedParams.has(key.toLowerCase()))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('&')
  return `${host}${path}${params ? `?${params}` : ''}`
}

export function dedupeResults(results: readonly SearchResult[], limit: number): SearchResult[] {
  const kept: SearchResult[] = []
  const seen = new Set<string>()
  for (const result of results) {
    if (kept.length >= limit) break
    let key: string
    try {
      key = searchResultKey(result.url)
    } catch {
      continue
    }
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(result)
  }
  return kept
}

/**
 * DuckDuckGo HTML 搜索（免 API key）：当 Tavily 空结果或失败时作为备用源。
 * 用项目 UA 才能绕过 DDG 的自动化反爬；返回标题 + 真实 URL，摘要留空。
 */
export async function duckDuckGoSearch(query: string, signal: AbortSignal): Promise<SearchResult[]> {
  const endpoint = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query)
  const response = await fetch(endpoint, {
    headers: { 'User-Agent': 'dsh-web-agent/1.0', Accept: 'text/html' },
    redirect: 'follow',
    signal,
  })
  if (!response.ok) return []
  const html = await response.text()
  const results: SearchResult[] = []
  for (const block of html.split(/<div class="result/).slice(1)) {
    const anchor = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block)
    if (!anchor) continue
    const redirect = new URL(anchor[1], 'https://duckduckgo.com')
    const target = redirect.searchParams.get('uddg') ?? anchor[1]
    let url: URL
    try { url = new URL(target) } catch { continue }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
    const title = anchor[2]
      .replace(/<[^>]+>/g, '')
      .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#x27;/g, "'")
      .trim().slice(0, 200)
    if (!title) continue
    results.push({ title, url: url.href, snippet: '' })
  }
  return results
}

export function hostOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, '') } catch { return '' }
}

/**
 * Serper 网页搜索（Google 索引）：当 Tavily 额度用尽或覆盖不到（如 B 站视频简介）时作为备用/补充源。
 * 返回标题 + 真实 URL + 摘要；google.com/goto 重定向链接尝试解码回目标地址。
 */
export async function serperSearch(query: string, apiKey: string, signal: AbortSignal): Promise<SearchResult[]> {
  const response = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, gl: 'cn', hl: 'zh-cn', num: 10 }),
    signal,
  })
  if (!response.ok) return []
  const data = await response.json() as { organic?: Array<{ title?: string; link?: string; snippet?: string }> }
  const results: SearchResult[] = []
  for (const item of data.organic ?? []) {
    if (!item.link) continue
    const url = decodeSerperLink(item.link)
    if (!url) continue
    results.push({ title: (item.title ?? '').slice(0, 200), url, snippet: (item.snippet ?? '').slice(0, 900) })
  }
  return results
}

function decodeSerperLink(link: string): string {
  // 直接的 http(s) 链接直接使用。
  if (/^https?:\/\//i.test(link)) return link
  // google.com/goto 重定向：url 参数是 base64 protobuf，尝试按可见 ASCII 提取首个 http(s) 串。
  try {
    const redirect = new URL(link)
    const target = redirect.searchParams.get('url') ?? ''
    const decoded = Buffer.from(target, 'base64').toString('latin1')
    const match = /https?:\/\/[^\x00-\x20"]+/i.exec(decoded)
    if (match) return match[0]
  } catch { /* fall through */ }
  return ''
}

function languageNeutralPath(host: string, pathname: string): string {
  let path = pathname
  try {
    path = decodeURIComponent(pathname)
  } catch { /* Keep the encoded path when it cannot be decoded. */ }
  path = path.replace(/\/{2,}/g, '/')
  if (path.length > 1) path = path.replace(/\/+$/, '')
  // Same article in zh / zh-hans / zh-cn is one source; different languages stay separate.
  if (wikiHost.test(host)) path = path.replace(/^\/([a-z]{2,3})(?:-[a-z0-9]{2,8})?\//, '/$1/')
  return path || '/'
}
