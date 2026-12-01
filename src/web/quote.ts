export function normalizeQuoteText(value: string): string {
  return value
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/　/g, ' ')
    .replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, '')
    .toLowerCase()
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
