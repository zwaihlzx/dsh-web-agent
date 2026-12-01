import { isIP } from 'node:net'
import { isPublicAddress } from '../http.ts'
import type { CrawlScopeSpec, NormalizedLink } from './types.ts'

/** 常见的跟踪参数与噪声参数，归一化时剥离。 */
const stripParams = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'fbclid', 'gclid', 'spm', 'from', 'ref', 'refer', 'share_token',
])

/**
 * 归一化链接：
 * - 剥离跟踪参数、hash
 * - http/https 标准端口、无凭据
 * - 公网地址校验（复用 web_fetch 同一规则）
 * 返回 null 表示该链接不可用（无效/非公网/超长）。
 */
export function normalizeLink(value: string, base: URL): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  if (/^(mailto:|javascript:|tel:|data:)/i.test(value.trim())) return null
  let url: URL
  try {
    url = new URL(value, base)
  } catch {
    return null
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return null
  if (isIP(hostname) && !isPublicAddress(hostname)) return null
  url.hash = ''
  for (const key of [...url.searchParams.keys()]) {
    if (stripParams.has(key.toLowerCase())) url.searchParams.delete(key)
  }
  // 空查询参数保留为无查询，减少同页异形。
  if (url.search === '?' || url.searchParams.size === 0) url.search = ''
  if (url.href.length > 2048) return null
  return url.href
}

/**
 * 把路径还原成用于范围比较的形式。
 * 编码斜杠/反斜杠或 NUL 在服务端解码后可能跨越目录边界（如 `..%2fadmin`），直接拒绝；
 * 其余编码字符解码后再折叠点段，避免用编码写法绕过 include/exclude。
 */
function comparablePath(pathname: string): string | null {
  if (/%(?:2f|5c|00)/i.test(pathname)) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return null
  const segments: string[] = []
  for (const segment of decoded.split('/')) {
    if (segment === '.') continue
    if (segment === '..') {
      if (segments.length > 1) segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.join('/') || '/'
}

/**
 * 判定 URL 是否在抓取范围内：
 * - 同一 host（子域不自动包含，验收清单更可控）
 * - 命中任一 include 前缀，且不命中 exclude
 * - include 为空时默认同 host 全站：站点内导航目录（列表 /item、详情 /news 等）结构各异，
 *   收窄到入口目录会把详情页挡在范围外；robots 与外站链接仍由其余防线处理
 */
export function inScope(url: string, scope: CrawlScopeSpec): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  const entry = new URL(scope.entry)
  if (parsed.hostname !== entry.hostname) return false
  const path = comparablePath(parsed.pathname)
  if (!path) return false
  if (scope.excludePrefixes.some(prefix => path.startsWith(prefix))) return false
  if (!scope.includePrefixes.length) return true
  return scope.includePrefixes.some(prefix => path.startsWith(prefix))
}

/**
 * 从 HTML 提取范围内链接。
 * 返回归一化后、在范围内、且发现自本页的链接（去重）。
 */
export function extractScopedLinks(html: string, pageUrl: string, scope: CrawlScopeSpec): NormalizedLink[] {
  const base = new URL(pageUrl)
  const seen = new Set<string>()
  const results: NormalizedLink[] = []
  for (const match of html.matchAll(/<a\b[^>]*?href\s*=\s*["']([^"']+)["']/gi)) {
    const raw = match[1].trim()
    const normalized = normalizeLink(raw, base)
    if (!normalized || seen.has(normalized) || !inScope(normalized, scope)) continue
    seen.add(normalized)
    results.push({ url: normalized, raw })
  }
  return results
}

/**
 * 从页面提取「下一页/加载更多」的候选链接。
 * 静态阶段只识别真实 <a href> 分页；js_required 的加载更多由 runner 标记。
 */
export function extractPaginationLinks(html: string, pageUrl: string): NormalizedLink[] {
  const base = new URL(pageUrl)
  const candidates: NormalizedLink[] = []
  for (const match of html.matchAll(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi)) {
    const raw = match[1].trim()
    const label = match[2].replace(/<[^>]*>/g, '').trim()
    const isNext = /^(?:下一页|下页|next|›|»)(?:\s*[›»→])?$/i.test(label)
    const relNext = /rel\s*=\s*["']next["']/i.test(match[0])
    if (!isNext && !relNext) continue
    const normalized = normalizeLink(raw, base)
    if (!normalized) continue
    candidates.push({ url: normalized, raw })
  }
  return candidates
}

/** canonical 声明：返回页面声明的规范地址（未声明或非法时为 null）。 */
export function canonicalOf(html: string, pageUrl: string): string | null {
  const match = /<link\b[^>]*?rel\s*=\s*["']canonical["'][^>]*?href\s*=\s*["']([^"']+)["']/i.exec(html)
    ?? /<link\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*?rel\s*=\s*["']canonical["']/i.exec(html)
  if (!match) return null
  return normalizeLink(match[1].trim(), new URL(pageUrl))
}
