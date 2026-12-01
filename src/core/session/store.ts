import { randomUUID } from 'node:crypto'
import {
  appendFileSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type { Message, SessionEvent, SessionEventPayload, ToolCall } from '../types.ts'

export interface SessionRecord {
  id: string
  path: string
  events: SessionEvent[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validToolCall(value: unknown): value is ToolCall {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string' && isRecord(value.arguments)
}

function validMessage(value: unknown): value is Message {
  if (!isRecord(value) || !['system', 'user', 'assistant', 'tool'].includes(String(value.role)) || typeof value.content !== 'string') return false
  if (value.toolCallId !== undefined && typeof value.toolCallId !== 'string') return false
  return value.toolCalls === undefined || (Array.isArray(value.toolCalls) && value.toolCalls.every(validToolCall))
}

function validTurn(payload: Record<string, unknown>): boolean {
  return typeof payload.turnId === 'string'
}

function validStep(payload: Record<string, unknown>): boolean {
  return validTurn(payload) && typeof payload.step === 'number' && Number.isInteger(payload.step) && payload.step > 0
}

function validPayload(value: unknown): value is SessionEventPayload {
  if (!isRecord(value) || typeof value.type !== 'string') return false
  switch (value.type) {
    case 'turn/start': return validTurn(value) && typeof value.input === 'string'
    case 'step/start':
    case 'step/end': return validStep(value)
    case 'message': return validMessage(value.message)
    case 'tool/start': return validStep(value) && validToolCall(value.call)
    case 'tool/end': return validStep(value) && validToolCall(value.call) && typeof value.output === 'string'
    case 'tool/error':
      return validStep(value) && validToolCall(value.call) && typeof value.error === 'string'
        && (value.code === undefined || typeof value.code === 'string')
    case 'turn/end': return validTurn(value) && typeof value.output === 'string' && (value.truncated === undefined || value.truncated === true) && (value.answerFormat === undefined || typeof value.answerFormat === 'string')
    case 'turn/error': return validTurn(value) && typeof value.error === 'string'
    default: return false
  }
}

function validEvent(value: unknown, expectedSeq: number): value is SessionEvent {
  return isRecord(value) && value.seq === expectedSeq && typeof value.time === 'string'
    && !Number.isNaN(Date.parse(value.time)) && validPayload(value.payload)
}

function invalidRecord(id: string, detail: string): Error {
  return new Error(`损坏的会话记录 ${id}：${detail}`)
}

function parseEvents(text: string, id: string): SessionEvent[] {
  if (!text) return []
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines.map((line, index) => {
    const lineNumber = index + 1
    if (!line.trim()) throw invalidRecord(id, `第 ${lineNumber} 行为空`)
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      throw invalidRecord(id, `第 ${lineNumber} 行不是有效 JSON`)
    }
    if (!validEvent(value, lineNumber)) {
      throw invalidRecord(id, `第 ${lineNumber} 行的事件结构或序号无效`)
    }
    return value
  })
}

function repairEvents(events: SessionEvent[], id: string): SessionEvent[] {
  const repairs: SessionEvent[] = []
  let turnId: string | undefined
  let closed = true
  let pendingCalls: ToolCall[] = []
  let answeredCalls = 0

  for (const { payload } of events) {
    if (payload.type === 'turn/start') {
      if (turnId && !closed) throw invalidRecord(id, '存在未结束却又开始下一轮的事件')
      turnId = payload.turnId
      closed = false
      pendingCalls = []
      answeredCalls = 0
      continue
    }
    if (!turnId || closed) throw invalidRecord(id, `${payload.type} 事件不在开放轮次内`)
    if (payload.type !== 'message' && payload.turnId !== turnId) {
      throw invalidRecord(id, '事件的轮次 ID 不一致')
    }
    if (payload.type === 'message') {
      const { message } = payload
      if (message.role === 'system') throw invalidRecord(id, '会话历史中不应包含系统消息')
      if (message.role === 'assistant') {
        if (answeredCalls < pendingCalls.length) throw invalidRecord(id, '助手在工具响应补齐前开始了下一步')
        pendingCalls = message.toolCalls ?? []
        answeredCalls = 0
      } else if (message.role === 'tool') {
        if (answeredCalls >= pendingCalls.length || message.toolCallId !== pendingCalls[answeredCalls].id) {
          throw invalidRecord(id, '工具响应与助手调用顺序不匹配')
        }
        answeredCalls++
      }
    } else if (payload.type === 'turn/end' || payload.type === 'turn/error') {
      if (answeredCalls < pendingCalls.length) throw invalidRecord(id, '已结束轮次缺少工具响应')
      closed = true
    }
  }

  if (turnId && !closed) {
    for (const call of pendingCalls.slice(answeredCalls)) {
      repairs.push({
        seq: events.length + repairs.length + 1,
        time: new Date().toISOString(),
        payload: { type: 'message', message: {
          role: 'tool',
          toolCallId: call.id,
          content: 'Error: 上一轮在工具完成前中断，未获得工具结果。',
        } },
      })
    }
    repairs.push({
      seq: events.length + repairs.length + 1,
      time: new Date().toISOString(),
      payload: { type: 'turn/error', turnId, error: '上一轮意外中断，恢复时已补齐缺失的工具错误响应。' },
    })
  }
  return repairs
}

function sessionPath(directory: string, id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(id)) throw new Error('会话 ID 只能包含字母、数字和连字符，且最长 128 字符')
  const root = resolve(directory)
  const path = resolve(root, id, 'session.jsonl')
  if (!path.startsWith(root + sep)) throw new Error('会话记录必须位于会话目录内')
  return path
}

export function createSessionRecord(directory: string, id: string = randomUUID()): SessionRecord {
  const path = sessionPath(directory, id)
  mkdirSync(resolve(directory), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(path), { mode: 0o700 })
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
  return { id, path, events: [] }
}

export function deleteSessionRecord(directory: string, id: string): void {
  const path = sessionPath(realpathSync(directory), id)
  const folder = dirname(path)
  if (!lstatSync(folder).isDirectory() || !lstatSync(path).isFile()) {
    throw new Error('只能删除本地会话记录')
  }
  unlinkSync(path)
  // The title sidecar belongs to this record; the lock file is owned by whichever process holds it.
  try { unlinkSync(join(folder, 'title.txt')) } catch {}
  try { rmdirSync(folder) } catch {}
}

function existingSessionPath(directory: string, id: string): string {
  const path = sessionPath(directory, id)
  let realRoot: string
  let realPath: string
  try {
    realRoot = realpathSync(resolve(directory))
    realPath = realpathSync(path)
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') throw new Error(`会话记录不存在：${id}`)
    throw error
  }
  if (!realPath.startsWith(realRoot + sep)) throw new Error('会话记录必须位于会话目录内')
  return realPath
}

export function lockSessionRecord(directory: string, id: string): () => void {
  const lockPath = existingSessionPath(directory, id) + '.lock'
  let descriptor: number
  try {
    // shortcut: abrupt exits leave a lock for manual recovery. Use OS-backed locking if recovery must be automatic.
    descriptor = openSync(lockPath, 'wx', 0o600)
  } catch (error) {
    if (!isRecord(error) || error.code !== 'EEXIST') throw error
    throw new Error(`会话 ${id} 已被锁定。请先关闭使用它的终端。若终端异常退出，确认会话已无写入进程后再手动移除锁文件：${lockPath}`)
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

function readEvents(text: string, id: string, allowEmpty: boolean): SessionEvent[] {
  const events = parseEvents(text, id)
  if (!events.length) {
    if (allowEmpty) return events
    throw new Error(`会话记录没有可恢复的对话历史：${id}`)
  }
  if (events.every(event => ['tool/start', 'tool/end', 'tool/error'].includes(event.payload.type))) {
    throw new Error(`旧会话记录只包含工具 trace，不能恢复对话：${id}`)
  }
  return events
}

export function loadSessionRecord(
  directory: string,
  id: string,
  { allowEmpty = false, repair = true } = {},
): SessionRecord {
  const realPath = existingSessionPath(directory, id)
  const text = readFileSync(realPath, 'utf8')
  const events = readEvents(text, id, allowEmpty)
  const repairs = repairEvents(events, id)
  const pendingText = text
    ? (text.endsWith('\n') ? '' : '\n') + repairs.map(event => JSON.stringify(event) + '\n').join('')
    : ''
  if (repair && pendingText) appendFileSync(realPath, pendingText)
  return { id, path: realPath, events: [...events, ...repairs] }
}

/** Read-only async load for session listings: avoids blocking the event loop and never writes repairs. */
export async function loadSessionRecordAsync(
  directory: string,
  id: string,
  { allowEmpty = false } = {},
): Promise<SessionRecord> {
  const realPath = existingSessionPath(directory, id)
  const text = await readFile(realPath, 'utf8')
  const events = readEvents(text, id, allowEmpty)
  return { id, path: realPath, events: [...events, ...repairEvents(events, id)] }
}

export function appendSessionEvent(path: string, event: SessionEvent): void {
  appendFileSync(path, JSON.stringify(event) + '\n')
}
