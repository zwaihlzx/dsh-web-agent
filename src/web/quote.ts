function normalizeGlyphs(value: string): string {
  return value
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/　/g, ' ')
    .replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

export function normalizeQuoteText(value: string): string {
  return normalizeGlyphs(value).replace(/\s+/g, '').toLowerCase()
}

export function quoteTokens(value: string): string[] {
  return value.match(/[㐀-鿿]|[a-z0-9]+/g) ?? []
}

export function subsequenceEnd(needle: string[], haystack: string[], from: number): number {
  let hi = from
  for (const token of needle) {
    while (hi < haystack.length && haystack[hi] !== token) hi++
    if (hi >= haystack.length) return -1
    hi++
  }
  return hi
}

export function quoteMatchesIn(sourceText: string, quote: string): boolean {
  const fragments = normalizeQuoteText(quote)
    .split(/…{2,}|…|\.\.\.|[；;]/)
    .map(part => quoteTokens(part))
    .filter(tokens => tokens.length >= 2)
  if (!fragments.length) return false
  const haystack = quoteTokens(normalizeQuoteText(sourceText))
  let offset = 0
  return fragments.every((fragment) => {
    const end = subsequenceEnd(fragment, haystack, offset)
    if (end < 0) return false
    offset = end
    return true
  })
}

function normalizeStrictQuote(value: string): string {
  return normalizeGlyphs(value.normalize('NFC'))
    .replace(/(?<=\p{Script=Han})\s+|\s+(?=\p{Script=Han})/gu, '')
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
