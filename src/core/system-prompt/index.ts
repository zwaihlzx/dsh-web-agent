import type { PromptSection } from '../types.ts'
import type { Scope } from '../scope/index.ts'

export function assembleSystemPrompt(
  global: readonly PromptSection[] = [],
  scope?: Scope,
): string {
  const merged = new Map<string, PromptSection>()
  for (const section of global) merged.set(section.name, section)
  for (const section of scope?.sections() ?? []) merged.set(section.name, section)

  return [...merged.values()]
    .sort((a, b) => a.order - b.order || compareName(a.name, b.name))
    .map(section => section.text)
    .filter(text => text.length > 0)
    .join('\n\n')
}

function compareName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
