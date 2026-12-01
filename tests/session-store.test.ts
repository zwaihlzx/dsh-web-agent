import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { Agent, Session } from '../src/core/index.ts'
import type { Llm, Message } from '../src/core/index.ts'
import { createSessionRecord, loadSessionRecord, loadSessionRecordAsync } from '../src/core/session/store.ts'
import type { SessionEvent, SessionEventPayload } from '../src/core/types.ts'

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-session-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function event(seq: number, payload: SessionEventPayload): SessionEvent {
  return { seq, time: '2026-11-19T00:00:00.000Z', payload }
}

function writeEvents(path: string, events: SessionEvent[]): void {
  writeFileSync(path, events.map(item => JSON.stringify(item) + '\n').join(''))
}

test('不存在、损坏和只有旧 trace 的记录均明确报错并保留原文件', (t) => {
  const directory = temporaryDirectory(t)
  assert.throws(() => loadSessionRecord(directory, 'missing'), /会话记录不存在：missing/)

  const oldTrace = createSessionRecord(directory, 'old-trace')
  const oldEvent = event(1, {
    type: 'tool/start', turnId: 'old', step: 1,
    call: { id: 'call', name: 'web_search', arguments: { query: '旧搜索' } },
  })
  writeEvents(oldTrace.path, [oldEvent])
  const oldText = readFileSync(oldTrace.path, 'utf8')
  assert.throws(() => loadSessionRecord(directory, oldTrace.id), /只包含工具 trace.*不能恢复对话/)
  assert.equal(readFileSync(oldTrace.path, 'utf8'), oldText)

  const damaged = createSessionRecord(directory, 'damaged')
  writeFileSync(damaged.path, '{"seq":1}\n')
  const damagedText = readFileSync(damaged.path, 'utf8')
  assert.throws(() => loadSessionRecord(directory, damaged.id), /损坏的会话记录 damaged.*事件结构或序号无效/)
  assert.equal(readFileSync(damaged.path, 'utf8'), damagedText)

  const empty = createSessionRecord(directory, 'empty')
  assert.throws(() => loadSessionRecord(directory, empty.id), /没有可恢复的对话历史/)
  assert.equal(readFileSync(empty.path, 'utf8'), '')
})

test('空会话允许读取时不会写回换行，同步与异步加载一致', async (t) => {
  const directory = temporaryDirectory(t)
  const empty = createSessionRecord(directory, 'empty-read')
  assert.deepEqual(loadSessionRecord(directory, empty.id, { allowEmpty: true }).events, [])
  assert.equal(readFileSync(empty.path, 'utf8'), '')
  assert.deepEqual((await loadSessionRecordAsync(directory, empty.id, { allowEmpty: true })).events, [])
  assert.equal(readFileSync(empty.path, 'utf8'), '')
})

test('恢复补齐末尾换行，但拒绝轮次 ID 不一致的记录', (t) => {
  const directory = temporaryDirectory(t)
  const record = createSessionRecord(directory, 'turn-end')
  const start = event(1, { type: 'turn/start', turnId: 'turn', input: '问题' })
  const message = event(2, { type: 'message', message: { role: 'user', content: '问题' } })
  const end = event(3, { type: 'turn/end', turnId: 'wrong', output: '回答' })
  const text = [start, message, end].map(item => JSON.stringify(item)).join('\n')
  writeFileSync(record.path, text)
  assert.throws(() => loadSessionRecord(directory, record.id), /轮次 ID 不一致/)
  assert.equal(readFileSync(record.path, 'utf8'), text)

  const valid = [start, message, { ...end, payload: { ...end.payload, turnId: 'turn' } }]
  const validText = valid.map(item => JSON.stringify(item)).join('\n')
  writeFileSync(record.path, validText)
  assert.deepEqual(loadSessionRecord(directory, record.id).events, valid)
  assert.equal(readFileSync(record.path, 'utf8'), validText + '\n')
})

test('会话 ID 阻止路径逃逸和指向会话目录外的符号链接', (t) => {
  const directory = temporaryDirectory(t)
  const root = join(directory, 'sessions')
  mkdirSync(root)
  assert.throws(() => loadSessionRecord(root, '../outside'), /会话 ID 只能包含/)

  const id = 'linked'
  mkdirSync(join(root, id))
  const outside = join(directory, 'outside.jsonl')
  writeFileSync(outside, '')
  symlinkSync(outside, join(root, id, 'session.jsonl'))
  assert.throws(() => loadSessionRecord(root, id), /必须位于会话目录内/)
  assert.equal(readFileSync(outside, 'utf8'), '')
})

test('异常中断时修复本地工具日志，下一轮模型上下文排除中断轮', async (t) => {
  const directory = temporaryDirectory(t)
  const created = createSessionRecord(directory, 'interrupted')
  const calls = [
    { id: 'a', name: 'web_search', arguments: { query: '第一页' } },
    { id: 'b', name: 'web_fetch', arguments: { url: 'https://example.com' } },
  ]
  const events = [
    event(1, { type: 'turn/start', turnId: 'turn', input: '旧问题' }),
    event(2, { type: 'message', message: { role: 'user', content: '旧问题' } }),
    event(3, { type: 'step/start', turnId: 'turn', step: 1 }),
    event(4, { type: 'message', message: { role: 'assistant', content: '', toolCalls: calls } }),
    event(5, { type: 'tool/start', turnId: 'turn', step: 1, call: calls[0] }),
    event(6, { type: 'tool/end', turnId: 'turn', step: 1, call: calls[0], output: '旧工具结果' }),
    event(7, { type: 'message', message: { role: 'tool', toolCallId: 'a', content: '旧工具结果' } }),
    event(8, { type: 'tool/start', turnId: 'turn', step: 1, call: calls[1] }),
  ]
  writeEvents(created.path, events)
  const original = readFileSync(created.path, 'utf8')
  const restored = loadSessionRecord(directory, created.id)
  assert.equal(restored.events.length, 10)
  assert(readFileSync(restored.path, 'utf8').startsWith(original))
  assert.equal(restored.events[8].payload.type, 'message')
  assert.equal(restored.events[9].payload.type, 'turn/error')

  const session = new Session(restored.id, restored.events)
  let received: Message[] = []
  const llm: Llm = { async complete({ messages }) {
    received = messages
    return { content: '恢复成功' }
  } }
  const agent = new Agent({ llm, session, tools: [] })
  assert.equal(await agent.run('新问题'), '恢复成功')
  agent.dispose()
  const savedToolMessages = session.history().filter(message => message.role === 'tool')
  assert.deepEqual(savedToolMessages.map(message => message.toolCallId), ['a', 'b'])
  assert.match(savedToolMessages[1].content, /上一轮在工具完成前中断/)
  assert.deepEqual(received, [{ role: 'user', content: '新问题' }])
})

test('turn/end 的截断标记只接受 true，恢复后保留', (t) => {
  const directory = temporaryDirectory(t)
  const record = createSessionRecord(directory, 'truncated')
  const start = event(1, { type: 'turn/start', turnId: 'turn', input: '问题' })
  const message = event(2, { type: 'message', message: { role: 'user', content: '问题' } })
  const end = event(3, { type: 'turn/end', turnId: 'turn', output: '半截回答', truncated: true })
  writeEvents(record.path, [start, message, end])
  assert.deepEqual(loadSessionRecord(directory, record.id).events.at(-1), end)
  writeEvents(record.path, [start, message, { ...end, payload: { ...end.payload, truncated: false } } as unknown as SessionEvent])
  assert.throws(() => loadSessionRecord(directory, record.id), /事件结构或序号无效/)
})
