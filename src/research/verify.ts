import { quoteMatchesIn } from '../web/quote.ts'
import type { EvidenceClaim, SourceSnapshot, VerifiedCitation, VerifiedClaim } from './types.ts'

export function verifyClaim(claim: EvidenceClaim, snapshots: ReadonlyMap<string, SourceSnapshot>): VerifiedClaim {
  const citations: VerifiedCitation[] = claim.citations.map((ref) => {
    const snapshot = snapshots.get(ref.sourceId)
    if (!snapshot) {
      return { sourceId: ref.sourceId, location: ref.location, quote: ref.quote, url: '', status: 'unknown_source', reason: '没有这个来源 ID 的快照' }
    }
    const fragment = snapshot.fragments.find(f => f.index === ref.location)
    if (!fragment) {
      return { sourceId: ref.sourceId, location: ref.location, quote: ref.quote, url: snapshot.url, status: 'no_location', reason: `片段/页码 ${ref.location} 超出范围` }
    }
    if (!quoteMatchesIn(fragment.text, ref.quote)) {
      return { sourceId: ref.sourceId, location: ref.location, quote: ref.quote, url: snapshot.url, status: 'not_found', reason: '找不到逐字引文' }
    }
    return { sourceId: ref.sourceId, location: ref.location, quote: ref.quote, url: snapshot.url, status: 'matched' }
  })
  return { id: claim.id, statement: claim.statement, citations }
}
