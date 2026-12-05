import { strictQuoteMatchesIn } from '../web/quote.ts'
import type { ClaimBasis, EvidenceClaim, SourceSnapshot, VerifiedCitation, VerifiedClaim } from './types.ts'

export function verifyClaim(claim: EvidenceClaim & { basis?: ClaimBasis }, snapshots: ReadonlyMap<string, SourceSnapshot>): VerifiedClaim {
  const basis: ClaimBasis = claim.basis ?? 'quoted'
  const citations: VerifiedCitation[] = claim.citations.map((ref) => {
    const snapshot = snapshots.get(ref.sourceId)
    if (!snapshot) {
      return { sourceId: ref.sourceId, location: ref.location, quote: ref.quote, url: '', status: 'unknown_source', reason: '没有这个来源 ID 的快照' }
    }
    const citation = { ...ref, url: snapshot.url, kind: snapshot.kind }
    const fragment = snapshot.fragments.find(f => f.index === ref.location)
    if (!fragment) {
      return { ...citation, status: 'no_location', reason: `片段/页码 ${ref.location} 超出范围` }
    }
    if (!strictQuoteMatchesIn(fragment.text, ref.quote)) {
      return { ...citation, status: 'not_found', reason: '找不到逐字引文' }
    }
    const url = snapshot.kind === 'pdf' ? new URL(`#page=${ref.location}`, snapshot.url).href : snapshot.url
    return { ...citation, url, status: 'matched' }
  })
  return { id: claim.id, statement: claim.statement, citations, basis, ...(claim.reasoning ? { reasoning: claim.reasoning } : {}) }
}
