import { createHash } from 'node:crypto'
import type { RawPage, SourceFragment, SourceSnapshot } from './types.ts'

export function hashText(text: string): string {
  return createHash('sha256').update(text.normalize('NFKC')).digest('hex')
}

export function splitFragments(text: string): SourceFragment[] {
  return text.split(/\n{2,}/).map(s => s.trim()).filter(Boolean)
    .map((text, i) => ({ index: i + 1, text }))
}

export function snapshotFromRaw(raw: RawPage, id: string): SourceSnapshot {
  const fragments = raw.pdf
    ? raw.pdf.pages.map(p => ({ index: p.page, text: p.text }))
    : splitFragments(raw.text)
  return {
    id,
    url: raw.url,
    title: raw.title,
    kind: raw.pdf ? 'pdf' : 'html',
    fetchedAt: new Date().toISOString(),
    contentHash: hashText(fragments.map(f => f.text).join('\n')),
    truncated: raw.truncated,
    fragments,
  }
}
