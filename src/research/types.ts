export interface RawPage {
  url: string
  title: string
  text: string
  rendered?: true
  pdf?: { pages: { page: number; text: string }[] }
}

export interface SourceFragment { index: number; text: string }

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
}

export interface CitationRef { sourceId: string; location: number; quote: string }

export type ClaimBasis = 'quoted' | 'derived' | 'deficient'
export interface EvidenceClaim {
  id: string
  statement: string
  citations: CitationRef[]
  basis: ClaimBasis
  reasoning?: string
}

export type CitationStatus = 'matched' | 'not_found' | 'no_location' | 'unknown_source'
export interface VerifiedCitation {
  sourceId: string
  location: number
  quote: string
  url: string
  status: CitationStatus
  kind?: SourceSnapshot['kind']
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
}
