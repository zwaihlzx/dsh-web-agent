#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { benchModelSteps, createBenchReview } from './bench-review.ts'
import { terminalText, withTruncationNotice } from './cli.ts'
import { Agent, OpenAICompatibleLlm, UsageCollector, withUsageCollector } from './core/index.ts'
import type { SessionEvent } from './core/types.ts'
import { formatAnswerEvidence, inspectAnswerEvidence } from './local-session-view.ts'
import { webPlugin } from './web/plugin.ts'
import { summarizeWebToolUsage, type WebReadDiagnostic } from './web/usage.ts'

async function loadRunnerConfig(): Promise<{ tavily: string; serper?: string }> {
  const config = await readFile(new URL('../.env', import.meta.url), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  const env = config ? parseEnv(config) : {}
  // 只透传读取所需的配置，不整份加载 .env，也不放行保留地址段。
  if (process.env.DSH_DOH_FALLBACK === undefined && env.DSH_DOH_FALLBACK !== undefined) {
    process.env.DSH_DOH_FALLBACK = env.DSH_DOH_FALLBACK
  }
  const tavily = (process.env.TAVILY_API_KEY ?? env.TAVILY_API_KEY)?.trim()
  const serper = (process.env.SERPER_API_KEY ?? env.SERPER_API_KEY)?.trim()
  if (!tavily && !serper) throw new Error('缺少 TAVILY_API_KEY 或 SERPER_API_KEY，请设置环境变量或项目目录下的 .env')
  return { tavily: tavily ?? '', serper }
}

function traceRows(events: readonly SessionEvent[]) {
  return events.flatMap<Record<string, unknown>>(({ time, payload }) => {
    const base = { turn: 1, time: Date.parse(time) }
    if (payload.type === 'message' && payload.message.role !== 'tool') {
      return [{ ...base, role: payload.message.role, content: payload.message.content }]
    }
    if (payload.type === 'tool/end' || payload.type === 'tool/error') {
      return [{
        ...base, role: 'tool', name: payload.call.name, arguments: payload.call.arguments,
        result: payload.type === 'tool/end' ? payload.output : `Error: ${payload.error}`,
      }]
    }
    return []
  })
}

const [baseFlag, address, keyFlag, modelKey, subcommand, prompt] = process.argv.slice(2)
const attachments = /!?\[(附件\s*\d+)\]\(<?(https?:\/\/[^\s)>]+)>?\)/gu
const sensitive = new Map<string, string>()
function hide(value: string, label = '[已隐藏]') {
  if (!value) return
  sensitive.set(value, label)
  sensitive.set(encodeURIComponent(value), label)
}
hide(modelKey ?? '')
for (const [, label, link] of (prompt ?? '').matchAll(attachments)) hide(link, `[${label}]`)

function redact(text: string): string {
  let cleaned = text.replace(attachments, '[$1]')
  for (const [value, label] of sensitive) cleaned = cleaned.replaceAll(value, () => label)
  return cleaned
}

function safeJson(value: unknown): string {
  return JSON.stringify(value, (_property, item: unknown) => {
    if (typeof item === 'string') return redact(item)
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).map(([key, field]) => [redact(key), field]))
    }
    return item
  })
}

async function main() {
  if (process.argv.length !== 8 || baseFlag !== '--baseurl' || keyFlag !== '--key' || subcommand !== 'prompt' ||
      !address || !modelKey?.trim() || !prompt?.trim()) {
    throw new Error('用法：harness-bench.ts --baseurl <模型地址> --key <临时凭据> prompt "题目"')
  }
  const baseUrl = URL.parse(address)
  if (baseUrl?.protocol !== 'https:' || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new Error('Runner 模型地址须使用 HTTPS，且不能包含凭据、查询参数或片段')
  }
  const { tavily, serper } = await loadRunnerConfig()
  hide(tavily)
  hide(serper ?? '')
  const attempts = { search: 0, read: 0 }
  const readDiagnostics: WebReadDiagnostic[] = []
  const start = performance.now()
  const timeoutMs = 120_000
  const signal = AbortSignal.timeout(timeoutMs)
  const model = createBenchReview(
    new OpenAICompatibleLlm({ baseUrl: baseUrl.href, apiKey: modelKey, model: null, timeoutMs: 30_000 }),
    prompt, attempts, start + timeoutMs,
  )
  const agent = new Agent({
    llm: model,
    plugins: [webPlugin({
      apiKey: tavily, serperApiKey: serper, onAttempt: (kind) => { attempts[kind]++ }, dedupeUnavailable: true,
      onDiagnostic: diagnostic => readDiagnostics.push(diagnostic),
    })],
    maxSteps: benchModelSteps,
    requireAnswer: true,
  })
  const collector = new UsageCollector()
  let answered = false
  let answerBytes = 0
  let traceBytes = 0
  try {
    const raw = await withUsageCollector(collector, () => agent.run(prompt, signal))
    const events = agent.session.snapshot()
    const result = inspectAnswerEvidence(raw, events)
    const answer = redact(terminalText([withTruncationNotice(result.answer, agent.session), formatAnswerEvidence(result.evidence)]
      .filter(Boolean).join('\n\n')))
    const traceData = traceRows(events).map((row, seq) => safeJson({ seq, ...row })).join('\n') + '\n'
    answerBytes = Buffer.byteLength(answer)
    traceBytes = Buffer.byteLength(traceData)
    if (answerBytes > 1024 ** 2 || traceBytes + 2 > 4 * 1024 ** 2) {
      throw new Error('答案或轨迹超过 Runner 的大小限制')
    }
    const trace = resolve(`dsh-bench-trace-${randomUUID()}.jsonl`)
    await writeFile(trace, traceData, { mode: 0o600, flag: 'wx' })
    // 默认落盘一份脱敏 trace 副本到项目内，供本地分析（不依赖 Runner 是否清理临时目录）。
    const traceCopy = fileURLToPath(new URL(`../evals/results/latest-trace-${Date.now()}.jsonl`, import.meta.url))
    await writeFile(traceCopy, traceData, { mode: 0o600 }).catch(() => {})
    // Escape angle brackets in the payload so page text cannot terminate the Runner's result block.
    const payload = JSON.stringify({ answer, outputs: [], trace }).replaceAll('<', '\\u003c')
    console.log(`<hb_result>\n${payload}\n</hb_result>`)
    answered = true
  } finally {
    const events = agent.session.snapshot()
    // 超时/中断的题不会走到写完整 trace 的代码，这里补一份 partial trace 落盘，消灭观测盲区。
    if (!answered && events.length) {
      const partialData = traceRows(events).map((row, seq) => safeJson({ seq, ...row })).join('\n') + '\n'
      const partialPath = fileURLToPath(new URL(`../evals/results/latest-trace-${Date.now()}-partial.jsonl`, import.meta.url))
      await writeFile(partialPath, partialData, { mode: 0o600 }).catch(() => {})
    }
    const end = events.at(-1)?.payload
    const readErrorCodes = [...new Set(events
      .filter(({ payload }) => payload.type === 'tool/error' && payload.call.name === 'web_fetch')
      .map(({ payload }) => payload.type === 'tool/error' ? (payload.code ?? 'error') : 'error'))]
    const diagnostic = JSON.stringify({
      time: new Date().toISOString(), status: answered ? 'answered' : signal.aborted ? 'timeout' : 'error',
      elapsedMs: Math.round(performance.now() - start), ...attempts, ...model.stats,
      successfulReads: events.filter(({ payload }) => payload.type === 'tool/end' && payload.call.name === 'web_fetch').length,
      toolErrors: events.filter(({ payload }) => payload.type === 'tool/error').length,
      readErrorCodes,
      answerBytes,
      traceBytes,
      truncated: end?.type === 'turn/end' && end.truncated === true,
      modelTokens: collector.summary(),
      webUsage: summarizeWebToolUsage(events, undefined, readDiagnostics),
    })
    agent.dispose()
    console.error(`[dsh-bench] ${diagnostic}`)
    // 默认落盘到项目内固定文件，避免 Runner 隔离环境变量时诊断丢失；显式设置 DSH_BENCH_DIAGNOSTICS 时仍用指定路径。
    const diagnosticsPath = process.env.DSH_BENCH_DIAGNOSTICS
      ?? fileURLToPath(new URL('../evals/results/latest-diagnostics.jsonl', import.meta.url))
    await appendFile(diagnosticsPath, diagnostic + '\n', { mode: 0o600 }).catch(() => {
      console.error('[dsh-bench] 无法保存本地诊断记录')
    })
  }
}

main().catch((error: unknown) => {
  console.error(terminalText(redact(error instanceof Error ? error.message : String(error))))
  process.exitCode = 1
})
