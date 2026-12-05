import { hashFragments } from './snapshot.ts'
import type { ImageEvidence, SourceSnapshot } from './types.ts'

export interface ImageRunDiff {
  added: string[]
  changed: string[]
  removed: string[]
  same: string[]
  uncaptured: { pageUrl: string; run: 'a' | 'b' }[]
}

export interface RunDiff {
  added: string[]
  changed: string[]
  missing: string[]
  unchanged: string[]
  images?: ImageRunDiff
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

function imageKey(pageUrl: string, imageUrl: string): string {
  return pageUrl + '\u0000' + imageUrl
}

/** 图像证据差异：URL 相同按 SHA-256 对比（换图也报变化）；某页仅一次运行采到图报「未采集」。 */
export function diffImageEvidence(baseline: readonly ImageEvidence[], current: readonly ImageEvidence[]): ImageRunDiff {
  const before = new Map(baseline.map(image => [imageKey(image.pageUrl, image.imageUrl), image]))
  const after = new Map(current.map(image => [imageKey(image.pageUrl, image.imageUrl), image]))
  const diff: ImageRunDiff = { added: [], changed: [], removed: [], same: [], uncaptured: [] }
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(key)
    const fresh = after.get(key)
    if (!old) diff.added.push(key)
    else if (!fresh) diff.removed.push(key)
    else if (old.sha256 === fresh.sha256) diff.same.push(key)
    else diff.changed.push(key)
  }
  const pages = new Set([...baseline, ...current].map(image => image.pageUrl))
  for (const pageUrl of [...pages].sort()) {
    const had = baseline.some(image => image.pageUrl === pageUrl)
    const has = current.some(image => image.pageUrl === pageUrl)
    if (had !== has) diff.uncaptured.push({ pageUrl, run: had ? 'a' : 'b' })
  }
  return diff
}

export function diffRuns(
  baseline: readonly SourceSnapshot[],
  current: readonly SourceSnapshot[],
  baselineImages: readonly ImageEvidence[] = [],
  currentImages: readonly ImageEvidence[] = [],
): RunDiff {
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
  if (baselineImages.length || currentImages.length) {
    diff.images = diffImageEvidence(baselineImages, currentImages)
  }
  return diff
}
