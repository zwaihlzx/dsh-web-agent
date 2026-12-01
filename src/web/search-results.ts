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
