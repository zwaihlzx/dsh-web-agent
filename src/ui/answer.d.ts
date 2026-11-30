export interface AnswerCitation {
  url: string
  aliases?: string[]
  pages?: number[]
  status: 'error' | 'read' | 'snippet'
  earlier?: boolean
}

export interface ResolvedCitation {
  label: string
  href?: string
  note?: string
}

export function resolveCitation(
  value: string,
  label: string | undefined,
  citations: readonly AnswerCitation[],
): ResolvedCitation
