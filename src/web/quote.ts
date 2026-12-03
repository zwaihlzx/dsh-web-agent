function normalizeGlyphs(value: string): string {
  return value
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/　/g, ' ')
    .replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

function normalizeStrictQuote(value: string): string {
  return normalizeGlyphs(value.normalize('NFC'))
    .replace(/(?<=\p{Script=Han})\s+|\s+(?=\p{Script=Han})/gu, '')
    .replace(/(?<=\p{Script=Greek})\s+|\s+(?=\p{Script=Greek})/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function strictQuoteMatchesIn(sourceText: string, quote: string): boolean {
  const source = normalizeStrictQuote(sourceText)
  const fragments = normalizeStrictQuote(quote).split(/…+|\.{3,}/).map(part => part.trim()).filter(Boolean)
  if (!fragments.some(part => /[\p{L}\p{N}]/u.test(part))) return false

  let offset = 0
  for (const fragment of fragments) {
    const prefix = /^[0-9]/.test(fragment) ? '(?<![0-9][.,])' : ''
    const suffix = /[0-9]$/.test(fragment) ? '(?![.,][0-9])' : ''
    const left = /^[a-z0-9]/i.test(fragment) ? '(?<![a-zA-Z0-9])' : ''
    const right = /[a-z0-9]$/i.test(fragment) ? '(?![a-zA-Z0-9])' : ''
    const pattern = new RegExp(prefix + left + fragment.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&') + right + suffix, 'gu')
    pattern.lastIndex = offset
    if (!pattern.exec(source)) return false
    offset = pattern.lastIndex
  }
  return true
}
