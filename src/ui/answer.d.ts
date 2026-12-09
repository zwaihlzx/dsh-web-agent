export interface AnswerCitation {
  url: string
  aliases?: string[]
  pages?: number[]
  status: 'error' | 'read' | 'snippet'
  snippet?: boolean
  earlier?: boolean
}

export interface ResolvedCitation {
  label: string
  href?: string
  note?: string
}

export const snippetMarker: string
export const bareCitationUrl: RegExp
export function snippetMarkerLengthAt(text: string, end: number): number
export function splitBareCitation(value: string): [value: string, tail: string]

export function resolveCitation(
  value: string,
  label: string | undefined,
  citations: readonly AnswerCitation[],
): ResolvedCitation

export function splitTruncatedTail(text: string): { body: string; tail: string }
