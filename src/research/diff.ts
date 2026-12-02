import { hashFragments } from './snapshot.ts'
import type { SourceSnapshot } from './types.ts'

export interface RunDiff {
  added: string[]
  changed: string[]
  missing: string[]
  unchanged: string[]
}

function latestByUrl(snapshots: readonly SourceSnapshot[]): Map<string, SourceSnapshot> {
  const byUrl = new Map<string, SourceSnapshot>()
  for (const snapshot of snapshots) {
    const prior = byUrl.get(snapshot.url)
    if (!prior || prior.fetchedAt < snapshot.fetchedAt ||
      (prior.fetchedAt === snapshot.fetchedAt && prior.id.localeCompare(snapshot.id, 'en', { numeric: true }) < 0)) {
      byUrl.set(snapshot.url, snapshot)
    }
  }
  return byUrl
}

export function diffRuns(baseline: readonly SourceSnapshot[], current: readonly SourceSnapshot[]): RunDiff {
  const before = latestByUrl(baseline)
  const after = latestByUrl(current)
  const diff: RunDiff = { added: [], changed: [], missing: [], unchanged: [] }
  for (const url of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(url)
    const fresh = after.get(url)
    if (!old) diff.added.push(url)
    else if (!fresh) diff.missing.push(url)
    else if (hashFragments(old.kind, old.fragments) === hashFragments(fresh.kind, fresh.fragments)) diff.unchanged.push(url)
    else diff.changed.push(url)
  }
  return diff
}
