import type { UsageSummary } from '../core/llm/usage.ts'
import type { WebToolUsage } from '../web/usage.ts'

export interface RawPage {
  url: string
  title: string
  text: string
  html?: string
  rendered?: true
  pdf?: { pages: { page: number; text: string }[] }
}

export interface SourceFragment { index: number; text: string }

/** 网页快照内的候选图片（不含字节）。 */
export interface ImageCandidate {
  id: string
  snapshotId: string
  url: string
  alt?: string
  context?: string
}

export interface SourceSnapshot {
  id: string
  url: string
  title: string
  kind: 'html' | 'pdf'
  fetchedAt: string
  publishedAt?: string
  contentHash: string
  rendered?: true
  previewTruncated?: boolean
  fragments: SourceFragment[]
  images?: ImageCandidate[]
}

export type VisionStatus = 'captured' | 'observed' | 'failed'

/** 已捕获并（可能）识别的图像证据：字节落盘于 images/<id>.<ext>，账本只存元数据与观察。 */
export interface ImageEvidence {
  id: string
  snapshotId: string
  pageUrl: string
  imageUrl: string
  alt?: string
  context?: string
  capturedAt: string
  mediaType: string
  byteSize: number
  sha256: string
  file: string
  visionStatus: VisionStatus
  observation?: string
  visionModel?: string
  visionError?: string
}

export type CitationKind = 'text' | 'image'
export interface CitationRef { sourceId: string; location: number; quote: string; kind?: CitationKind }

export type ClaimBasis = 'quoted' | 'derived' | 'deficient'
export interface EvidenceClaim {
  id: string
  statement: string
  citations: CitationRef[]
  basis: ClaimBasis
  reasoning?: string
}

export type CitationStatus = 'matched' | 'not_found' | 'no_location' | 'unknown_source' | 'image_verified' | 'image_missing' | 'image_corrupt' | 'image_unreadable'
export interface VerifiedCitation {
  sourceId: string
  location: number
  quote: string
  url: string
  status: CitationStatus
  kind?: SourceSnapshot['kind']
  citationKind?: CitationKind
  file?: string
  reason?: string
}
export interface VerifiedClaim {
  id: string
  statement: string
  citations: VerifiedCitation[]
  basis: ClaimBasis
  reasoning?: string
}

export interface ResearchTask {
  id: string
  question: string
  sourceUrl?: string
  timeRange?: { start?: string; end?: string }
  siteAllowlist?: string[]
  searchLimit: number
  readLimit: number
}

export interface ResearchRun {
  id: string
  taskId: string
  task?: ResearchTask
  startedAt: string
  finishedAt?: string
  model: string
  promptVersion: string
  status: 'running' | 'done' | 'failed'
  error?: string
  searchQueries: string[]
  fetches: { url: string; ok: boolean; code?: string; reason?: string }[]
  imageCalls?: number
  usage?: UsageSummary
  webUsage?: WebToolUsage
}
