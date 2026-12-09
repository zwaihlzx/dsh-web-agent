export interface CompletionInput {
  answer?: unknown
  error?: unknown
  truncated?: unknown
}

export interface CompletionStatus {
  reported: boolean
  valid: boolean
  invalidReason: string | null
  cleanedEmpty: boolean
  markupLeak: boolean
  placeholder: boolean
  truncated: boolean
}

export function completionStatus(input: CompletionInput): CompletionStatus
