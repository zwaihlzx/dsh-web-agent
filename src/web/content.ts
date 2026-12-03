import type { PdfPage } from './pdf.ts'
import { publicUrl } from './http.ts'

type PageLink = { label: string; url: string }

export function extractPage(html: string, pageUrl: string): { title: string; text: string; links: PageLink[] } {
  const title = clean(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').slice(0, 200)
  // shortcut: static HTML extraction only; use a maintained parser when complex pages become a requirement.
  const text = clean(html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|nav|footer|header|noscript|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:br|\/p|\/div|\/h[1-6]|\/li|\/section|\/article)\b[^>]*>/gi, '\n'))
  return { title, text, links: extractPageLinks(html, pageUrl) }
}

function extractPageLinks(html: string, pageUrl: string): PageLink[] {
  let base: URL
  try { base = publicUrl(pageUrl) } catch { return [] }
  const seen = new Set([base.href])
  const links: PageLink[] = []
  let remaining = 2000
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
  for (const match of markup.matchAll(/<a(?=\s)[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>([\s\S]*?)<\/a\s*>/gi)) {
    const label = clean(match[4]).slice(0, 80)
    if (!label) continue
    let url: URL
    try { url = publicUrl(new URL(clean(match[1] ?? match[2] ?? match[3]), base).href) } catch { continue }
    if (url.origin !== base.origin || seen.has(url.href)) continue
    const link = { label, url: url.href }
    const size = JSON.stringify(link).length + 1
    if (size > remaining) continue
    remaining -= size
    links.push(link)
    seen.add(url.href)
    if (links.length === 16) break
  }
  return links
}

function clean(value: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return value.replace(/<[^>]*>/g, ' ').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, name: string) => {
    if (!name.startsWith('#')) return named[name.toLowerCase()] ?? entity
    const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' '
  }).replace(/[ \t\r]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function robotsAllows(text: string, url: URL): boolean {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = []
  let group = { agents: [] as string[], rules: [] as { allow: boolean; path: string }[] }
  let sawRule = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#', 1)[0]
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (key === 'user-agent') {
      if (sawRule) { groups.push(group); group = { agents: [], rules: [] }; sawRule = false }
      group.agents.push(value.toLowerCase())
    } else if (group.agents.length && (key === 'allow' || key === 'disallow')) {
      sawRule = true
      if (value) group.rules.push({ allow: key === 'allow', path: value })
    }
  }
  groups.push(group)
  const specific = groups.filter(g => g.agents.includes('dsh-web-agent'))
  const selected = specific.length ? specific : groups.filter(g => g.agents.includes('*'))
  const path = robotsPath(url.pathname + url.search)
  let allowed = true
  let longest = -1
  for (const rule of selected.flatMap(g => g.rules)) {
    const rulePath = robotsPath(rule.path)
    if (!robotsMatches(path, rulePath)) continue
    const length = rulePath.replace(/[*$]/g, '').length
    if (length > longest || (length === longest && rule.allow)) {
      longest = length
      allowed = rule.allow
    }
  }
  return allowed
}

function robotsMatches(path: string, rule: string): boolean {
  const end = rule.endsWith('$')
  const parts = (end ? rule.slice(0, -1) : rule).split('*')
  if (!path.startsWith(parts[0])) return false
  let offset = parts[0].length
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]
    if (end && i === parts.length - 1) {
      return path.endsWith(part) && path.length - part.length >= offset
    }
    const index = path.indexOf(part, offset)
    if (index < 0) return false
    offset = index + part.length
  }
  return !end || offset === path.length
}

function robotsPath(value: string): string {
  return value.replace(/[^\x00-\x7f]/gu, character => encodeURIComponent(character))
    .replace(/%([\da-f]{2})/gi, (encoded, hex: string) => {
      const character = String.fromCharCode(parseInt(hex, 16))
      return /[\w.~-]/.test(character) ? character : encoded.toUpperCase()
    })
}

export interface ReadEvidence {
  sourceId: string
  fragments: readonly { index: number; text: string }[]
}

type PageContent = { url: string; requestedUrl?: string; title: string; rendered?: true } & (
  { text: string; links?: readonly PageLink[] } | { pages: readonly PdfPage[] }
)

export function pageJson(source: PageContent, evidence?: ReadEvidence): string {
  return pagePreview(source, evidence).json
}

export function pagePreview(source: PageContent, evidence?: ReadEvidence): { json: string; truncated: boolean } {
  const { url, requestedUrl, title, rendered } = source
  const pageRanges: { page: number; start: number; end: number }[] = []
  let fullText = ''
  if ('pages' in source) {
    for (const { page, text } of source.pages) {
      fullText += `${fullText ? '\n\n' : ''}[PDF 第 ${page} 页]\n`
      const start = fullText.length
      fullText += text
      pageRanges.push({ page, start, end: fullText.length })
    }
  } else {
    fullText = evidence
      ? evidence.fragments.map(fragment => `[片段 ${fragment.index}]\n${fragment.text}`).join('\n\n')
      : source.text
  }
  const linkList = 'links' in source ? source.links : undefined
  const serialize = (text: string, links: typeof linkList) => JSON.stringify({
    url, requestedUrl, title, text, rendered,
    ...(evidence ? { sourceId: evidence.sourceId } : {}),
    ...(links?.length ? { links } : {}),
    ...('pages' in source ? {
      pdf: true,
      pages: pageRanges.filter(({ start }) => start < text.length).map(({ page }) => page),
      pageRanges: pageRanges.filter(({ start }) => start < text.length)
        .map(({ page, start, end }) => ({ page, start, end: Math.min(text.length, end) })),
    } : {}),
    truncated: text.length < fullText.length,
    ...(links !== linkList ? { linksTruncated: true } : {}),
  })
  let links = linkList
  const outputLimit = evidence ? 20_000 : 12_000
  let text = fullText.slice(0, 12_000)
  // Keep a small body reserve: if links alone squeeze it out, drop links first instead of text.
  const reserve = Math.min(1000, fullText.length)
  if (links?.length && serialize(fullText.slice(0, reserve), links).length > outputLimit) links = undefined
  let result = serialize(text, links)
  while (result.length > outputLimit) {
    if (text.length) text = text.slice(0, Math.floor(text.length * 0.8))
    else if (links?.length) links = undefined
    else break
    result = serialize(text, links)
  }
  return { json: result, truncated: text.length < fullText.length }
}
