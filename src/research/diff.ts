import type { SourceSnapshot } from './types.ts'

export interface RunDiff {
  added: string[]      // 当前 run 有、基线没有的 URL
  changed: string[]    // 两个 run 都有、但内容哈希不同的 URL
  missing: string[]    // 基线有、当前 run 没有的 URL
  unchanged: string[]  // 两个 run 都有、哈希相同的 URL
}

export function diffRuns(baseline: readonly SourceSnapshot[], current: readonly SourceSnapshot[]): RunDiff {
  const baseByUrl = new Map(baseline.map(s => [s.url, s]))
  const added: string[] = []
  const changed: string[] = []
  const unchanged: string[] = []
  for (const s of current) {
    const old = baseByUrl.get(s.url)
    if (!old) added.push(s.url)
    else if (old.contentHash !== s.contentHash) changed.push(s.url)
    else unchanged.push(s.url)
  }
  const currentUrls = new Set(current.map(s => s.url))
  const missing = baseline.filter(s => !currentUrls.has(s.url)).map(s => s.url)
  return { added, changed, missing, unchanged }
}
