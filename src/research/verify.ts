import { createHash } from 'node:crypto'
import { strictQuoteMatchesIn } from '../web/quote.ts'
import type { ClaimBasis, EvidenceClaim, ImageEvidence, SourceSnapshot, VerifiedCitation, VerifiedClaim } from './types.ts'

export function verifyClaim(claim: Omit<EvidenceClaim, 'basis'> & { basis?: ClaimBasis }, snapshots: ReadonlyMap<string, SourceSnapshot>): VerifiedClaim {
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

/**
 * 离线核验：文本引文走原有逐字匹配；图像引文（kind=image）核对证据编号、
 * 本地文件与 SHA-256，任何一步失败都返回带证据编号的原因。断网可用。
 */
export async function verifyClaimsAsync(
  claims: readonly EvidenceClaim[],
  snapshots: ReadonlyMap<string, SourceSnapshot>,
  images: ReadonlyMap<string, ImageEvidence>,
  readImageFile: (file: string) => Promise<Buffer>,
): Promise<VerifiedClaim[]> {
  return Promise.all(claims.map(async (claim) => {
    const basis: ClaimBasis = claim.basis ?? 'quoted'
    const citations: VerifiedCitation[] = []
    for (const ref of claim.citations) {
      if (ref.kind === 'image') {
        const evidence = images.get(ref.sourceId)
        const base = {
          sourceId: ref.sourceId, location: ref.location, quote: ref.quote,
          citationKind: 'image' as const, url: evidence?.imageUrl ?? '', file: evidence?.file,
        }
        if (!evidence) {
          citations.push({ ...base, status: 'unknown_source', reason: '没有这个图像证据编号：' + ref.sourceId })
          continue
        }
        if (evidence.visionStatus !== 'observed') {
          citations.push({ ...base, status: 'image_unreadable', reason: `图片未完成识别（证据 ${evidence.id}）` })
          continue
        }
        let bytes: Buffer
        try {
          bytes = await readImageFile(evidence.file)
        } catch {
          citations.push({ ...base, status: 'image_missing', reason: `图片文件缺失（证据 ${evidence.id}）：${evidence.file}` })
          continue
        }
        const sha = createHash('sha256').update(bytes).digest('hex')
        if (sha !== evidence.sha256) {
          citations.push({ ...base, status: 'image_corrupt', reason: `图片文件与账本哈希不符（证据 ${evidence.id} 已损坏）` })
          continue
        }
        if (!strictQuoteMatchesIn(evidence.observation ?? '', ref.quote)) {
          citations.push({ ...base, status: 'not_found', reason: '图像观察中找不到此引文（证据 ' + evidence.id + '）' })
          continue
        }
        citations.push({ ...base, status: 'image_verified' })
        continue
      }
      const snapshot = snapshots.get(ref.sourceId)
      if (!snapshot) {
        citations.push({ sourceId: ref.sourceId, location: ref.location, quote: ref.quote, url: '', status: 'unknown_source', reason: '没有这个来源 ID 的快照' })
        continue
      }
      const citation = { ...ref, url: snapshot.url, kind: snapshot.kind }
      const fragment = snapshot.fragments.find(f => f.index === ref.location)
      if (!fragment) {
        citations.push({ ...citation, status: 'no_location', reason: `片段/页码 ${ref.location} 超出范围` })
        continue
      }
      if (!strictQuoteMatchesIn(fragment.text, ref.quote)) {
        citations.push({ ...citation, status: 'not_found', reason: '找不到逐字引文' })
        continue
      }
      const url = snapshot.kind === 'pdf' ? new URL(`#page=${ref.location}`, snapshot.url).href : snapshot.url
      citations.push({ ...citation, url, status: 'matched' })
    }
    return { id: claim.id, statement: claim.statement, citations, basis, ...(claim.reasoning ? { reasoning: claim.reasoning } : {}) }
  }))
}
