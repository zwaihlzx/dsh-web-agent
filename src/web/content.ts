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
  const specific = groups.filter((g) => g.agents.includes('dsh-web-agent'))
  const selected = specific.length ? specific : groups.filter((g) => g.agents.includes('*'))
  const path = robotsPath(url.pathname + url.search)
  const matches = selected.flatMap((g) => g.rules).filter((rule) => {
    const rulePath = robotsPath(rule.path)
    const end = rulePath.endsWith('$')
    const pattern = (end ? rulePath.slice(0, -1) : rulePath)
      .split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
    return new RegExp(`^${pattern}${end ? '$' : ''}`).test(path)
  }).sort((a, b) => robotsPath(b.path).replace(/[*$]/g, '').length - robotsPath(a.path).replace(/[*$]/g, '').length || Number(b.allow) - Number(a.allow))
  return matches[0]?.allow ?? true
}

function robotsPath(value: string): string {
  return value.replace(/[^\x00-\x7f]/gu, (character) => encodeURIComponent(character))
    .replace(/%([\da-f]{2})/gi, (encoded, hex: string) => {
      const character = String.fromCharCode(parseInt(hex, 16))
      return /[\w.~-]/.test(character) ? character : encoded.toUpperCase()
    })
}

export function pageJson(page: { url: string; title: string; text: string }): string {
  let text = page.text.slice(0, 6000)
  let result = JSON.stringify({ ...page, text, truncated: text.length < page.text.length })
  while (result.length > 12_000) {
    text = text.slice(0, Math.floor(text.length * 0.8))
    result = JSON.stringify({ ...page, text, truncated: true })
  }
  return result
}
