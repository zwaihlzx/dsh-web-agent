import { randomUUID } from 'node:crypto'
import {
  appendFileSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import type { CrawlEvent, CrawlEventPayload, CrawlTask, PageRecord } from './types.ts'

export const crawlsDirectory = () => join(homedir(), '.dsh-web-agent', 'crawls')

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validPageContent(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.title === 'string' && typeof value.text === 'string' && typeof value.section === 'string'
    && Array.isArray(value.tables) && value.tables.every(row => Array.isArray(row) && row.every(cell => typeof cell === 'string'))
    && Array.isArray(value.attachments) && value.attachments.every(item => typeof item === 'string')
    && (value.publishedAt === undefined || typeof value.publishedAt === 'string')
}

function validPageRecord(value: unknown): value is PageRecord {
  if (!isRecord(value) || typeof value.url !== 'string') return false
  if (value.foundFrom !== undefined && typeof value.foundFrom !== 'string') return false
  if (value.status === 'fetched') {
    return validPageContent(value.content)
      && (value.canonicalUrl === undefined || typeof value.canonicalUrl === 'string')
  }
  if (value.status === 'skipped') return typeof value.reason === 'string'
  if (value.status === 'failed') return typeof value.code === 'string' && typeof value.error === 'string'
  return false
}

function validPayload(value: unknown): value is CrawlEventPayload {
  if (!isRecord(value) || typeof value.type !== 'string') return false
  switch (value.type) {
    case 'task/start':
      return typeof value.entry === 'string' && isRecord(value.scope) && isRecord(value.budget)
        && Array.isArray((value.scope as Record<string, unknown>).includePrefixes)
    case 'page/discovered':
      return typeof value.url === 'string' && (value.foundFrom === undefined || typeof value.foundFrom === 'string')
    case 'page/result':
      return typeof value.url === 'string' && validPageRecord(value.record)
    case 'task/end':
      return typeof value.reason === 'string' && isRecord(value.summary)
        && typeof (value.summary as Record<string, unknown>).fetched === 'number'
    default:
      return false
  }
}

function validEvent(value: unknown, expectedSeq: number): value is CrawlEvent {
  return isRecord(value) && value.seq === expectedSeq && typeof value.time === 'string'
    && !Number.isNaN(Date.parse(value.time)) && validPayload(value.payload)
}

function invalidTask(id: string, detail: string): Error {
  return new Error(`损坏的抓取任务记录 ${id}：${detail}`)
}

function parseEvents(text: string, id: string): CrawlEvent[] {
  if (!text) return []
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines.map((line, index) => {
    const lineNumber = index + 1
    if (!line.trim()) throw invalidTask(id, `第 ${lineNumber} 行为空`)
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      throw invalidTask(id, `第 ${lineNumber} 行不是有效 JSON`)
    }
    if (!validEvent(value, lineNumber)) {
      throw invalidTask(id, `第 ${lineNumber} 行的事件结构或序号无效`)
    }
    return value
  })
}

function taskPath(directory: string, id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(id)) {
    throw new Error('任务 ID 只能包含字母、数字和连字符，且最长 128 字符')
  }
  const root = resolve(directory)
  const path = resolve(root, id, 'task.jsonl')
  if (!path.startsWith(root + sep)) throw new Error('任务记录必须位于抓取目录内')
  return path
}

export function createCrawlTask(
  directory: string,
  payload: CrawlEventPayload & { type: 'task/start' },
  id: string = randomUUID(),
): CrawlTask {
  if (payload.type !== 'task/start') throw new Error('新任务必须以 task/start 事件开始')
  const path = taskPath(directory, id)
  mkdirSync(resolve(directory), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(path), { mode: 0o700 })
  const event: CrawlEvent = { seq: 1, time: new Date().toISOString(), payload }
  writeFileSync(path, JSON.stringify(event) + '\n', { flag: 'wx', mode: 0o600 })
  return { id, directory: resolve(directory), path, events: [event] }
}

export function deleteCrawlTask(directory: string, id: string): void {
  const path = taskPath(realpathSync(directory), id)
  const folder = dirname(path)
  if (!lstatSync(folder).isDirectory() || !lstatSync(path).isFile()) {
    throw new Error('只能删除本地抓取任务')
  }
  unlinkSync(path)
  try { unlinkSync(join(folder, 'task.jsonl.lock')) } catch {}
  try {
    const entries = readdirSync(folder)
    if (!entries.length) rmdirSync(folder)
  } catch {}
}

function existingTaskPaths(directory: string, id: string): { root: string; path: string } {
  const path = taskPath(directory, id)
  let realRoot: string
  let realPath: string
  try {
    realRoot = realpathSync(resolve(directory))
    realPath = realpathSync(path)
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') throw new Error(`抓取任务不存在：${id}`)
    throw error
  }
  if (!realPath.startsWith(realRoot + sep)) throw new Error('任务记录必须位于抓取目录内')
  return { root: realRoot, path: realPath }
}

/** 持有任务文件锁；与 runner 的写入互斥，恢复期间防止两个进程同时跑同一任务。 */
export function lockCrawlTask(directory: string, id: string): () => void {
  const lockPath = existingTaskPaths(directory, id).path + '.lock'
  let descriptor: number
  try {
    descriptor = openSync(lockPath, 'wx', 0o600)
  } catch (error) {
    if (!isRecord(error) || error.code !== 'EEXIST') throw error
    throw new Error(`任务 ${id} 已被锁定。请先停止正在运行它的进程；异常退出后确认无写入进程再移除：${lockPath}`)
  }
  const unlock = () => unlinkSync(lockPath)
  try {
    writeFileSync(descriptor, `${process.pid}\n`)
  } catch (error) {
    unlock()
    throw error
  } finally {
    closeSync(descriptor)
  }
  return unlock
}

export function loadCrawlTask(directory: string, id: string): CrawlTask {
  const { root, path: realPath } = existingTaskPaths(directory, id)
  const events = parseEvents(readFileSync(realPath, 'utf8'), id)
  if (!events.length || events[0].payload.type !== 'task/start') {
    throw invalidTask(id, '缺少 task/start 起始事件')
  }
  // task/end 之后不允许再出现任何事件。
  const endedAt = events.findIndex(event => event.payload.type === 'task/end')
  if (endedAt >= 0 && endedAt !== events.length - 1) {
    throw invalidTask(id, 'task/end 之后仍有事件')
  }
  return { id, directory: root, path: realPath, events }
}

/** 事件进度（内存态）,由 runner 在锁内维护并逐条落盘。 */
export class CrawlLog {
  readonly id: string
  readonly path: string
  private readonly events: CrawlEvent[]

  constructor(task: CrawlTask) {
    this.id = task.id
    this.path = task.path
    this.events = [...task.events]
  }

  append(payload: CrawlEventPayload): CrawlEvent {
    const event: CrawlEvent = {
      seq: this.events.length + 1,
      time: new Date().toISOString(),
      payload,
    }
    this.events.push(event)
    appendFileSync(this.path, JSON.stringify(event) + '\n')
    return event
  }

  snapshot(): readonly CrawlEvent[] {
    return this.events.map(event => structuredClone(event))
  }
}
