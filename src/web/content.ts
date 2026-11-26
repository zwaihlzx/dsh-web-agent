import type { PdfPage } from './pdf.ts'

export function extractPage(html: string): { title: string; text: string } {
  const title = clean(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').slice(0, 200)
  // shortcut: static HTML extraction only; use a maintained parser when complex pages become a requirement.
  const text = clean(html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|nav|footer|header|noscript|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:br|\/p|\/div|\/h[1-6]|\/li|\/section|\/article)\b[^>]*>/gi, '\n'))
  return { title, text }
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

export function pageJson(source: { url: string; requestedUrl?: string; title: string } & (
  { text: string } | { pages: readonly PdfPage[] }
)): string {
  const { url, requestedUrl, title } = source
  const pageStarts: { page: number; offset: number }[] = []
  let fullText = ''
  if ('pages' in source) {
    for (const { page, text } of source.pages) {
      fullText += `${fullText ? '\n\n' : ''}[PDF 第 ${page} 页]\n`
      pageStarts.push({ page, offset: fullText.length })
      fullText += text
    }
  } else {
    fullText = source.text
  }
  const serialize = (text: string) => JSON.stringify({
    url, requestedUrl, title, text,
    ...('pages' in source ? { pdf: true, pages: pageStarts.filter(({ offset }) => offset < text.length).map(({ page }) => page) } : {}),
    truncated: text.length < fullText.length,
  })
  let text = fullText.slice(0, 6000)
  let result = serialize(text)
  while (result.length > 12_000) {
    text = text.slice(0, Math.floor(text.length * 0.8))
    result = serialize(text)
  }
  return result
}
