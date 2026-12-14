import type { SessionEvent } from '../core/types.ts'

/**
 * 网页工具上下文统计：只读后处理，复用 Session 的 tool/end 与快照片段，不改动网页工具链路。
 * 仅统计数字，不保留任何网页正文、题目或查询内容。
 */

export type WebReadOutcome = 'success' | 'rejected' | 'blocked' | 'timeout' | 'failed'

/** 一次 web_fetch 逻辑调用的脱敏诊断；物理请求含重试，但不把 robots 请求冒充正文请求。 */
export interface WebReadDiagnostic {
  outcome: WebReadOutcome
  code?: string
  /** 是否实际消耗一次读取额度。 */
  charged: boolean
  transportSuccess: boolean
  extractionSuccess: boolean
  /** 是否取得可进入文本证据链的正文；图片候选页不自动计入。 */
  usable: boolean
  physicalRequests: number
  retries: number
  redirects: number
  cacheShortCircuits: number
  fallbackAttempts: number
  fallbackSuccess: number
  durationMs: number
  returnedChars: number
  lastStage?: string
  stageDurationsMs?: Record<string, number>
}

export interface WebToolUsage {
  searchCalls: number
  /** 读取尝试次数（含失败）。 */
  readCalls: number
  readErrorCount: number
  /** 搜索结果一次性返回给模型的字符数。 */
  searchOutputChars: number
  /** 网页正文一次性返回给模型的字符数（仅成功读取的 tool/end）。 */
  readOutputChars: number
  /** 正文被 preview 截断的读取次数（输出 JSON 内 truncated:true）。 */
  truncatedReadCount: number
  /** 工具输出被 maxToolOutput 二次截断的次数（web_search / web_fetch）。 */
  toolOutputClippedCount: number
  uniqueReadUrls: number
  duplicateReadUrlCount: number
  /** 快照里的原始正文总字符数；无快照时为 null（不推测）。 */
  rawBodyChars: number | null
  /** PDF 实际读取页数（按快照片段计）；无快照时为 null。 */
  pdfPagesRead: number | null
  readAttempts: number
  chargedReads: number
  transportSuccess: number
  extractionSuccess: number
  usableReads: number
  rejectedReads: number
  blockedReads: number
  timeoutReads: number
  physicalReadRequests: number
  readRetries: number
  redirectCount: number
  cacheShortCircuits: number
  fallbackAttempts: number
  fallbackSuccess: number
  /** 各逻辑读取耗时之和；并行调用时不代表墙钟耗时。 */
  readDurationMs: number
  returnedChars: number
  usableReadRate: number | null
  accessibleReadAttempts: number
  accessibleUsableRate: number | null
  lastStageCounts: Record<string, number>
  stageDurationsMs: Record<string, number>
}

interface SnapshotLike {
  kind: 'html' | 'pdf'
  fragments: readonly { index: number; text: string }[]
}

const truncatedMark = /"truncated"\s*:\s*true/
const clippedMark = '[工具输出已截断]'

export function summarizeWebToolUsage(
  events: readonly SessionEvent[], snapshots?: readonly SnapshotLike[], diagnostics?: readonly WebReadDiagnostic[],
): WebToolUsage {
  const usage: WebToolUsage = {
    searchCalls: 0, readCalls: 0, readErrorCount: 0,
    searchOutputChars: 0, readOutputChars: 0,
    truncatedReadCount: 0, toolOutputClippedCount: 0,
    uniqueReadUrls: 0, duplicateReadUrlCount: 0,
    rawBodyChars: null, pdfPagesRead: null,
    readAttempts: diagnostics?.length ?? 0, chargedReads: 0,
    transportSuccess: 0, extractionSuccess: 0, usableReads: 0,
    rejectedReads: 0, blockedReads: 0, timeoutReads: 0,
    physicalReadRequests: 0, readRetries: 0, redirectCount: 0, cacheShortCircuits: 0,
    fallbackAttempts: 0, fallbackSuccess: 0, readDurationMs: 0, returnedChars: 0,
    usableReadRate: null, accessibleReadAttempts: 0, accessibleUsableRate: null,
    lastStageCounts: {}, stageDurationsMs: {},
  }
  const seenUrls = new Set<string>()
  let readUrlCount = 0

  for (const { payload } of events) {
    if (payload.type === 'tool/end') {
      if (payload.call.name === 'web_search') {
        usage.searchCalls++
        usage.searchOutputChars += payload.output.length
        if (payload.output.includes(clippedMark)) usage.toolOutputClippedCount++
      } else if (payload.call.name === 'web_fetch') {
        usage.readCalls++
        usage.readOutputChars += payload.output.length
        if (payload.output.includes(clippedMark)) usage.toolOutputClippedCount++
        if (truncatedMark.test(payload.output)) usage.truncatedReadCount++
        const url = typeof payload.call.arguments.url === 'string' ? payload.call.arguments.url : undefined
        if (url) {
          readUrlCount++
          seenUrls.add(url)
        }
      }
    } else if (payload.type === 'tool/error' && payload.call.name === 'web_fetch') {
      usage.readCalls++
      usage.readErrorCount++
      const url = typeof payload.call.arguments.url === 'string' ? payload.call.arguments.url : undefined
      if (url) {
        readUrlCount++
        seenUrls.add(url)
      }
    }
  }
  usage.uniqueReadUrls = seenUrls.size
  usage.duplicateReadUrlCount = readUrlCount - seenUrls.size
  if (!diagnostics) usage.readAttempts = usage.readCalls

  for (const diagnostic of diagnostics ?? []) {
    if (diagnostic.charged) usage.chargedReads++
    if (diagnostic.transportSuccess) usage.transportSuccess++
    if (diagnostic.extractionSuccess) usage.extractionSuccess++
    if (diagnostic.usable) usage.usableReads++
    if (diagnostic.outcome === 'rejected') usage.rejectedReads++
    if (diagnostic.outcome === 'blocked') {
      usage.blockedReads++
      if (diagnostic.charged) usage.accessibleReadAttempts--
    }
    if (diagnostic.outcome === 'timeout') usage.timeoutReads++
    usage.physicalReadRequests += diagnostic.physicalRequests
    usage.readRetries += diagnostic.retries
    usage.redirectCount += diagnostic.redirects
    usage.cacheShortCircuits += diagnostic.cacheShortCircuits
    usage.fallbackAttempts += diagnostic.fallbackAttempts
    usage.fallbackSuccess += diagnostic.fallbackSuccess
    usage.readDurationMs += diagnostic.durationMs
    usage.returnedChars += diagnostic.returnedChars
    if (diagnostic.lastStage) usage.lastStageCounts[diagnostic.lastStage] = (usage.lastStageCounts[diagnostic.lastStage] ?? 0) + 1
    for (const [stage, duration] of Object.entries(diagnostic.stageDurationsMs ?? {})) {
      usage.stageDurationsMs[stage] = (usage.stageDurationsMs[stage] ?? 0) + duration
    }
  }
  usage.accessibleReadAttempts += usage.chargedReads
  usage.usableReadRate = usage.chargedReads ? usage.usableReads / usage.chargedReads : null
  usage.accessibleUsableRate = usage.accessibleReadAttempts ? usage.usableReads / usage.accessibleReadAttempts : null

  if (snapshots?.length) {
    let rawBodyChars = 0
    let pdfPages = 0
    for (const snapshot of snapshots) {
      if (snapshot.kind === 'pdf') pdfPages += snapshot.fragments.length
      for (const fragment of snapshot.fragments) rawBodyChars += fragment.text.length
    }
    usage.rawBodyChars = rawBodyChars
    usage.pdfPagesRead = pdfPages
  }
  return usage
}
