import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionEvent, ToolCall } from '../src/core/types.ts'
import { summarizeWebToolUsage, type WebReadDiagnostic } from '../src/web/usage.ts'

const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({ id: `${name}-1`, name, arguments: args })

const end = (name: string, output: string, args: Record<string, unknown> = {}, seq = 1): SessionEvent => ({
  seq, time: new Date().toISOString(),
  payload: { type: 'tool/end', turnId: 't', step: 1, call: call(name, args), output },
})

const error = (name: string, message: string, args: Record<string, unknown> = {}, seq = 1): SessionEvent => ({
  seq, time: new Date().toISOString(),
  payload: { type: 'tool/error', turnId: 't', step: 1, call: call(name, args), error: message },
})

test('统计搜索与读取返回字符数、截断与二次截断', () => {
  const events = [
    end('web_search', JSON.stringify({ results: [{ title: 't', url: 'https://a.example/1' }] })),
    end('web_fetch', JSON.stringify({ url: 'https://a.example/1', text: '正文内容'.repeat(10), truncated: true }), { url: 'https://a.example/1' }, 2),
    end('web_fetch', '{"url":"https://b.example/2","text":"另一页"}...[工具输出已截断]', { url: 'https://b.example/2' }, 3),
  ]
  const usage = summarizeWebToolUsage(events)
  assert.equal(usage.searchCalls, 1)
  assert.equal(usage.readCalls, 2)
  assert.ok(usage.searchOutputChars > 0)
  assert.ok(usage.readOutputChars > 0)
  assert.equal(usage.truncatedReadCount, 1)
  assert.equal(usage.toolOutputClippedCount, 1)
  assert.equal(usage.uniqueReadUrls, 2)
  assert.equal(usage.duplicateReadUrlCount, 0)
  assert.equal(usage.rawBodyChars, null)
  assert.equal(usage.pdfPagesRead, null)
})

test('重复 URL 计入 duplicateReadUrlCount，失败读取计入 readCalls', () => {
  const events = [
    end('web_fetch', '{"text":"一"}', { url: 'https://a.example/1' }, 1),
    end('web_fetch', '{"text":"二"}', { url: 'https://a.example/1' }, 2),
    error('web_fetch', '读取超时', { url: 'https://b.example/2' }, 3),
  ]
  const usage = summarizeWebToolUsage(events)
  assert.equal(usage.readCalls, 3)
  assert.equal(usage.readErrorCount, 1)
  assert.equal(usage.uniqueReadUrls, 2)
  assert.equal(usage.duplicateReadUrlCount, 1)
})

test('有快照时给出原始正文长度与 PDF 页数', () => {
  const events = [end('web_fetch', '{"text":"一"}', { url: 'https://a.example/1' })]
  const snapshots = [
    { kind: 'html' as const, fragments: [{ index: 1, text: '一二三' }, { index: 2, text: '四五六' }] },
    { kind: 'pdf' as const, fragments: [{ index: 1, text: '第1页' }, { index: 2, text: '第2页' }, { index: 3, text: '第3页' }] },
  ]
  const usage = summarizeWebToolUsage(events, snapshots)
  assert.equal(usage.rawBodyChars, '一二三四五六第1页第2页第3页'.length)
  assert.equal(usage.pdfPagesRead, 3)
})

test('无快照时原始长度与 PDF 页数标记为 null，不推测', () => {
  const usage = summarizeWebToolUsage([end('web_search', '{}')])
  assert.equal(usage.rawBodyChars, null)
  assert.equal(usage.pdfPagesRead, null)
})

test('逻辑诊断区分有效正文、质量拒绝、规则拒绝、超时和不扣额短路', () => {
  const base: WebReadDiagnostic = {
    outcome: 'success', charged: true, transportSuccess: true, extractionSuccess: true, usable: true,
    physicalRequests: 1, retries: 0, redirects: 0, cacheShortCircuits: 0,
    fallbackAttempts: 0, fallbackSuccess: 0, durationMs: 12, returnedChars: 80, lastStage: 'complete',
    stageDurationsMs: { download: 4, extract: 1 },
  }
  const diagnostics: WebReadDiagnostic[] = [
    base,
    { ...base, outcome: 'rejected', code: 'garbled_text', usable: false, extractionSuccess: true, returnedChars: 0, lastStage: 'quality' },
    { ...base, outcome: 'blocked', code: 'site_blocked', usable: false, transportSuccess: false, extractionSuccess: false, physicalRequests: 0, returnedChars: 0, lastStage: 'robots' },
    { ...base, outcome: 'timeout', code: 'read_timeout', usable: false, transportSuccess: false, extractionSuccess: false, returnedChars: 0, lastStage: 'download' },
    { ...base, outcome: 'rejected', code: 'garbled_text', charged: false, usable: false, transportSuccess: false, extractionSuccess: false, physicalRequests: 0, cacheShortCircuits: 1, returnedChars: 0, lastStage: 'cache' },
    { ...base, physicalRequests: 2, retries: 1, redirects: 1, fallbackAttempts: 1, fallbackSuccess: 1 },
  ]
  const events = diagnostics.map((_, index) => index === 0 || index === 5
    ? end('web_fetch', '{"text":"正文"}', { url: `https://a.example/${index}` }, index + 1)
    : error('web_fetch', '读取失败', { url: `https://a.example/${index}` }, index + 1))
  const usage = summarizeWebToolUsage(events, undefined, diagnostics)
  assert.equal(usage.readCalls, 6)
  assert.equal(usage.readAttempts, 6)
  assert.equal(usage.chargedReads, 5)
  assert.equal(usage.transportSuccess, 3)
  assert.equal(usage.extractionSuccess, 3)
  assert.equal(usage.usableReads, 2)
  assert.equal(usage.rejectedReads, 2)
  assert.equal(usage.blockedReads, 1)
  assert.equal(usage.timeoutReads, 1)
  assert.equal(usage.physicalReadRequests, 5)
  assert.equal(usage.readRetries, 1)
  assert.equal(usage.redirectCount, 1)
  assert.equal(usage.cacheShortCircuits, 1)
  assert.equal(usage.fallbackAttempts, 1)
  assert.equal(usage.fallbackSuccess, 1)
  assert.equal(usage.readDurationMs, 72)
  assert.equal(usage.returnedChars, 160)
  assert.equal(usage.usableReadRate, 2 / 5)
  assert.equal(usage.accessibleReadAttempts, 4)
  assert.equal(usage.accessibleUsableRate, 2 / 4)
  assert.deepEqual(usage.lastStageCounts, { complete: 2, quality: 1, robots: 1, download: 1, cache: 1 })
  assert.deepEqual(usage.stageDurationsMs, { download: 24, extract: 6 })
})
