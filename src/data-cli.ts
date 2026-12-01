import {
  closeSync, fstatSync, openSync, readdirSync, readSync, statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deleteSessionRecord } from './core/session/store.ts'
import { deleteCrawlTask } from './web/crawl/store.ts'

const DAY_MS = 24 * 60 * 60 * 1000

type DataKind = 'sessions' | 'crawls'

interface DataScope {
  kind: DataKind
  label: string
  directory: string
}

export interface DataScopeStats extends DataScope {
  count: number
  bytes: number
  locked: number
  unfinished: number
}

export interface DataStats {
  root: string
  scopes: DataScopeStats[]
  sessionCount: number
  crawlCount: number
  sessionBytes: number
  crawlBytes: number
  accountCount: number
}

export interface PruneOptions {
  days: number
  apply?: boolean
  now?: number
}

export interface PruneCandidate {
  kind: DataKind
  label: string
  id: string
  ageDays: number
  bytes: number
}

export interface PruneResult {
  root: string
  cutoff: string
  apply: boolean
  candidates: PruneCandidate[]
  deleted: number
  freedBytes: number
  failed: { kind: DataKind; label: string; id: string; error: string }[]
  skipped: Record<string, number>
}

export const dataDirectory = () => join(homedir(), '.dsh-web-agent')

function directories(directory: string): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function accountNames(directory: string): string[] {
  return directories(directory)
}

function accountCount(root: string): number {
  try {
    return readdirSync(join(root, 'browser-sessions-accounts'), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json')).length
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
}

function folderBytes(folder: string): number {
  let bytes = 0
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const stats = statSync(join(folder, entry.name), { throwIfNoEntry: false })
    if (stats?.isFile()) bytes += stats.size
  }
  return bytes
}

function lastLine(path: string): string {
  const descriptor = openSync(path, 'r')
  try {
    const size = fstatSync(descriptor).size
    const length = Math.min(size, 8192)
    const buffer = Buffer.alloc(length)
    readSync(descriptor, buffer, 0, length, size - length)
    return buffer.toString('utf8').trimEnd().split('\n').at(-1) ?? ''
  } finally {
    closeSync(descriptor)
  }
}

function crawlEnded(path: string): boolean | undefined {
  try {
    const value = JSON.parse(lastLine(path)) as { payload?: { type?: string } }
    return value?.payload?.type === 'task/end'
  } catch {
    return undefined
  }
}

export function dataScopes(root = dataDirectory()): DataScope[] {
  const scopes: DataScope[] = [
    { kind: 'sessions', label: 'CLI 会话', directory: join(root, 'sessions') },
    { kind: 'sessions', label: '网页会话（owner）', directory: join(root, 'browser-sessions') },
  ]
  for (const name of accountNames(join(root, 'browser-sessions-users'))) {
    scopes.push({ kind: 'sessions', label: `网页会话（${name}）`, directory: join(root, 'browser-sessions-users', name) })
  }
  scopes.push({ kind: 'crawls', label: 'CLI 抓取', directory: join(root, 'crawls') })
  for (const name of accountNames(join(root, 'browser-sessions-crawls'))) {
    scopes.push({ kind: 'crawls', label: `网页抓取（${name}）`, directory: join(root, 'browser-sessions-crawls', name) })
  }
  return scopes
}

export function collectData(root = dataDirectory()): DataStats {
  const stats: DataStats = {
    root,
    scopes: [],
    sessionCount: 0,
    crawlCount: 0,
    sessionBytes: 0,
    crawlBytes: 0,
    accountCount: accountCount(root),
  }
  for (const scope of dataScopes(root)) {
    const entry: DataScopeStats = { ...scope, count: 0, bytes: 0, locked: 0, unfinished: 0 }
    for (const name of directories(scope.directory)) {
      const folder = join(scope.directory, name)
      const file = join(folder, scope.kind === 'sessions' ? 'session.jsonl' : 'task.jsonl')
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue
      entry.count++
      entry.bytes += folderBytes(folder)
      if (statSync(file + '.lock', { throwIfNoEntry: false })?.isFile()) entry.locked++
      if (scope.kind === 'crawls' && crawlEnded(file) === false) entry.unfinished++
    }
    stats.scopes.push(entry)
    if (scope.kind === 'sessions') {
      stats.sessionCount += entry.count
      stats.sessionBytes += entry.bytes
    } else {
      stats.crawlCount += entry.count
      stats.crawlBytes += entry.bytes
    }
  }
  return stats
}

export function pruneData(root = dataDirectory(), options: PruneOptions): PruneResult {
  if (!Number.isFinite(options.days) || options.days <= 0) throw new Error('--days 需要正数')
  const now = options.now ?? Date.now()
  const cutoff = now - options.days * DAY_MS
  const result: PruneResult = {
    root,
    cutoff: new Date(cutoff).toISOString(),
    apply: Boolean(options.apply),
    candidates: [],
    deleted: 0,
    freedBytes: 0,
    failed: [],
    skipped: {},
  }
  const skip = (reason: string) => { result.skipped[reason] = (result.skipped[reason] ?? 0) + 1 }
  for (const scope of dataScopes(root)) {
    for (const name of directories(scope.directory)) {
      const folder = join(scope.directory, name)
      const file = join(folder, scope.kind === 'sessions' ? 'session.jsonl' : 'task.jsonl')
      const fileStats = statSync(file, { throwIfNoEntry: false })
      if (!fileStats?.isFile()) continue
      if (statSync(file + '.lock', { throwIfNoEntry: false })?.isFile()) { skip('持锁，可能正在使用'); continue }
      if (fileStats.mtimeMs >= cutoff) { skip('未超过保留天数'); continue }
      if (scope.kind === 'crawls') {
        const ended = crawlEnded(file)
        if (ended === undefined) { skip('记录无法解析'); continue }
        if (!ended) { skip('抓取未结束，可继续'); continue }
      }
      const bytes = folderBytes(folder)
      const ageDays = Math.floor((now - fileStats.mtimeMs) / DAY_MS)
      result.candidates.push({ kind: scope.kind, label: scope.label, id: name, ageDays, bytes })
      if (!options.apply) continue
      try {
        if (scope.kind === 'sessions') deleteSessionRecord(scope.directory, name)
        else deleteCrawlTask(scope.directory, name)
        result.deleted++
        result.freedBytes += bytes
      } catch (error) {
        result.failed.push({
          kind: scope.kind,
          label: scope.label,
          id: name,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
  return result
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function usage(): void {
  console.log(`用法：
  npm run data                         统计会话与抓取任务的占用
  npm run data -- stats [--json]
  npm run data -- prune --days <n> [--apply] [--root <目录>] [--json]

选项：
  --root <目录>   数据目录，默认 ~/.dsh-web-agent
  --json          输出 JSON
  --apply         真正删除；不加时只列出会删除的项（dry-run）

prune 只删除超过 --days 天未更新的记录；持锁、未结束和无法解析的任务会跳过。
账号、配置和其他文件不受影响。默认数据目录包含会话和抓取任务，备份前先停止服务。`)
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  let command = 'stats'
  let root = dataDirectory()
  let days: number | undefined
  let apply = false
  let json = false
  const rest = [...argv]
  if (rest[0] && !rest[0].startsWith('-')) command = rest.shift()!
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--root' && rest[i + 1]) { root = rest[++i] }
    else if (arg === '--days' && rest[i + 1]) {
      days = Number(rest[++i])
      if (!Number.isFinite(days) || days <= 0) throw new Error('--days 需要正数')
    } else if (arg === '--apply') apply = true
    else if (arg === '--json') json = true
    else if (arg === '--help' || arg === '-h') { usage(); return }
    else throw new Error(`未知参数：${arg}（--help 查看用法）`)
  }

  if (command === 'stats') {
    const stats = collectData(root)
    if (json) {
      console.log(JSON.stringify(stats, null, 2))
      return
    }
    console.log(`数据目录：${stats.root}`)
    for (const scope of stats.scopes) {
      if (!scope.count) continue
      const extra = scope.kind === 'crawls'
        ? `，未结束 ${scope.unfinished}${scope.locked ? `，持锁 ${scope.locked}` : ''}`
        : scope.locked ? `，持锁 ${scope.locked}` : ''
      console.log(`  ${scope.label}：${scope.count} 项 / ${formatBytes(scope.bytes)}${extra}`)
    }
    console.log(`合计：会话 ${stats.sessionCount} 项 / ${formatBytes(stats.sessionBytes)}；抓取 ${stats.crawlCount} 项 / ${formatBytes(stats.crawlBytes)}；账号 ${stats.accountCount} 个`)
    if (!stats.sessionCount && !stats.crawlCount) console.log('（没有会话或抓取记录）')
    console.log('清理：npm run data -- prune --days 30（先 dry-run，确认后加 --apply）')
    return
  }

  if (command !== 'prune') throw new Error(`未知命令：${command}（--help 查看用法）`)
  if (days === undefined) throw new Error('prune 需要 --days <保留天数>')
  const result = pruneData(root, { days, apply })
  if (json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }
  const byKind = { sessions: 0, crawls: 0 }
  const bytesByKind = { sessions: 0, crawls: 0 }
  for (const candidate of result.candidates) {
    byKind[candidate.kind]++
    bytesByKind[candidate.kind] += candidate.bytes
  }
  console.log(`${result.apply ? '清理' : '将清理'}（早于 ${result.cutoff.slice(0, 10)}，保留 ${days} 天）：`)
  console.log(`  会话 ${byKind.sessions} 项 / ${formatBytes(bytesByKind.sessions)}；抓取 ${byKind.crawls} 项 / ${formatBytes(bytesByKind.crawls)}`)
  const skipped = Object.entries(result.skipped)
  if (skipped.length) console.log(`跳过：${skipped.map(([reason, count]) => `${reason} ${count}`).join('；')}`)
  if (result.apply) console.log(`已删除 ${result.deleted} 项，释放 ${formatBytes(result.freedBytes)}。`)
  else console.log('这是 dry-run，未删除任何文件。确认后重新执行并加 --apply。')
  if (result.failed.length) {
    console.error(`删除失败 ${result.failed.length} 项：`)
    for (const item of result.failed.slice(0, 10)) console.error(`  ${item.label} ${item.id}：${item.error}`)
    process.exitCode = 1
  }
}

export { main, formatBytes }

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(`错误：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
