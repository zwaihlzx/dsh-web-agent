import { createHash } from 'node:crypto'
import type { ImageCandidate, RawPage, SourceFragment, SourceSnapshot } from './types.ts'

export function hashText(text: string): string {
  return createHash('sha256').update(text.normalize('NFKC')).digest('hex')
}

export function splitFragments(text: string): SourceFragment[] {
  return text.split(/\n{2,}/).map(s => s.trim()).filter(Boolean)
    .map((text, i) => ({ index: i + 1, text }))
}

export function hashFragments(kind: SourceSnapshot['kind'], fragments: readonly SourceFragment[]): string {
  return hashText(JSON.stringify([kind, fragments.map(({ index, text }) => [index, text.replace(/\r\n/g, '\n').trim()])]))
}

export function snapshotFromRaw(raw: RawPage, id: string, images?: ImageCandidate[]): SourceSnapshot {
  const fragments = raw.pdf
    ? raw.pdf.pages.map(p => ({ index: p.page, text: p.text }))
    : splitFragments(raw.text)
  const kind = raw.pdf ? 'pdf' : 'html'
  return {
    id,
    url: raw.url,
    title: raw.title,
    kind,
    fetchedAt: new Date().toISOString(),
    contentHash: hashFragments(kind, fragments),
    ...(raw.rendered ? { rendered: true } : {}),
    fragments,
    ...(images?.length ? { images } : {}),
  }
}
