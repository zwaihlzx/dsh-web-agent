#!/usr/bin/env node
// 真实联网评测：调用付费模型与搜索 API。默认不属于 CI。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { completionStatus } from './status.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const src = pathToFileURL(join(repo, 'src')).href
const { Agent, OpenAICompatibleLlm, UsageCollector, withUsageCollector } = await import(`${src}/core/index.ts`)
const { TerminalSession } = await import(`${src}/cli.ts`)
const { auditAnswerCitations, formatCitationAudit, inspectAnswerEvidence } = await import(`${src}/local-session-view.ts`)
const { webPlugin } = await import(`${src}/web/plugin.ts`)
const { webLimits } = await import(`${src}/web/tools.ts`)
const { crawlPlugin } = await import(`${src}/web/crawl/plugin.ts`)
const { summarizeWebToolUsage } = await import(`${src}/web/usage.ts`)

const defaults = {
  file: join(here, 'questions.json'),
  out: join(here, 'results', 'last.json'),
  crawlDir: join(here, 'results', 'crawls'),
  timeoutMs: 180_000,
  maxSteps: 8,
}

function usage() {
  console.log(`用法：
  npm run eval
  npm run eval -- --file evals/questions.json --out evals/results/run.json
选项：
  --file <路径>       问题文件，默认 evals/questions.json
  --out <路径>        结果 JSON，默认 evals/results/last.json
  --crawl-dir <路径>  crawl_query 使用的任务目录，默认 evals/results/crawls
  --only 1,6,11       只跑指定题号（从 1 开始）
  --limit <n>         只跑前 n 题
  --timeout <秒>      每题超时，默认 180
  --max-steps <n>     每题模型调用上限，默认 8
  -h, --help          显示本说明

需要 .env 或环境变量中的 DEEPSEEK_API_KEY、DEEPSEEK_MODEL、TAVILY_API_KEY。
会消耗模型与搜索额度；结果含完整回答，写入 evals/results/（已被 git 忽略）。`)
}

function parseArgs(argv) {
  const options = { ...defaults, only: null, limit: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--help' || arg === '-h') { usage(); process.exit(0) }
    else if (arg === '--file' && next) { options.file = resolve(next); i++ }
    else if (arg === '--out' && next) { options.out = resolve(next); i++ }
    else if (arg === '--crawl-dir' && next) { options.crawlDir = resolve(next); i++ }
    else if (arg === '--only' && next) {
      options.only = next.split(',').map(value => Number(value.trim()))
      if (options.only.some(value => !Number.isInteger(value) || value < 1)) throw new Error(`--only 只接受从 1 开始的题号：${next}`)
      i++
    } else if (arg === '--limit' && next) {
      options.limit = Number(next)
      if (!Number.isInteger(options.limit) || options.limit < 1) throw new Error(`--limit 需要正整数：${next}`)
      i++
    } else if (arg === '--timeout' && next) {
      const seconds = Number(next)
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`--timeout 需要正数秒：${next}`)
      options.timeoutMs = seconds * 1000
      i++
    } else if (arg === '--max-steps' && next) {
      options.maxSteps = Number(next)
      if (!Number.isInteger(options.maxSteps) || options.maxSteps < 1) throw new Error(`--max-steps 需要正整数：${next}`)
      i++
    } else {
      throw new Error(`未知参数：${arg}（--help 查看用法）`)
    }
  }
  return options
}

const options = parseArgs(process.argv.slice(2))
const apiKey = process.env.DEEPSEEK_API_KEY?.trim()
const model = process.env.DEEPSEEK_MODEL?.trim()
const tavilyKey = process.env.TAVILY_API_KEY?.trim()
const serperKey = process.env.SERPER_API_KEY?.trim()
const renderHosts = (process.env.DSH_RENDER_HOSTS ?? '').split(',').map(value => value.trim()).filter(Boolean)
if (!apiKey || !model || (!tavilyKey && !serperKey)) {
  throw new Error('缺少 DEEPSEEK_API_KEY、DEEPSEEK_MODEL，以及 TAVILY_API_KEY 或 SERPER_API_KEY；请按 .env.example 配置后重试')
}

const questionFile = readFileSync(options.file)
const rawQuestions = JSON.parse(questionFile.toString('utf8'))
if (!Array.isArray(rawQuestions) || !rawQuestions.length) throw new Error(`${options.file} 中没有问题`)
const questions = rawQuestions.map((item, index) => {
  const question = typeof item === 'string' ? item : item?.question
  if (typeof question !== 'string' || !question.trim()) throw new Error(`第 ${index + 1} 题缺少 question`)
  return { id: typeof item === 'object' && item?.id != null ? item.id : index + 1, question: question.trim() }
})
let selected = questions
if (options.only) {
  const wanted = new Set(options.only)
  selected = questions.filter(({ id }) => wanted.has(Number(id)))
  if (selected.length !== wanted.size) throw new Error(`--only 中有题号不在 ${options.file} 范围：${[...wanted].join(',')}`)
}
if (options.limit) selected = selected.slice(0, options.limit)

mkdirSync(dirname(options.out), { recursive: true })
mkdirSync(options.crawlDir, { recursive: true })

function git(args) {
  try { return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() }
  catch { return null }
}

const modelBaseUrl = process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1'
const modelTimeoutMs = 30_000
const modelClient = new OpenAICompatibleLlm({ apiKey, model, baseUrl: modelBaseUrl, timeoutMs: modelTimeoutMs })
const trackedChanges = git(['status', '--porcelain', '--untracked-files=no'])
const metadata = {
  startedAt: new Date().toISOString(),
  commit: git(['rev-parse', 'HEAD']),
  trackedChanges: trackedChanges === null ? null : trackedChanges !== '',
  model,
  modelOrigin: new URL(modelBaseUrl).origin,
  searchProvider: 'tavily',
  questionSet: { name: basename(options.file), sha256: createHash('sha256').update(questionFile).digest('hex'), ids: selected.map(item => item.id) },
  budget: { steps: options.maxSteps, search: webLimits.search, read: webLimits.read, taskTimeoutMs: options.timeoutMs, modelTimeoutMs },
  flags: {
    DSH_DOH_FALLBACK: process.env.DSH_DOH_FALLBACK === '1',
    DSH_FAKE_IP_RANGE: process.env.DSH_FAKE_IP_RANGE === '1',
    DSH_PDFTOTEXT: Boolean(process.env.DSH_PDFTOTEXT),
  },
}
const metadataPath = `${options.out}.meta.json`
writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + '\n')

function textOf(output) {
  try {
    const parsed = JSON.parse(output)
    if (typeof parsed?.text === 'string') return parsed.text
  } catch {}
  return String(output)
}

function parseJson(output) {
  try { return JSON.parse(output) } catch { return null }
}

function fetchReason(item) {
  if (item.ok !== false) return null
  switch (item.code) {
    case 'site_blocked': return 'rules_disallowed'
    case 'redirect_blocked': return 'redirect_blocked'
    case 'site_rules_unavailable': return 'rules_unconfirmable'
    case 'source_not_found': return 'not_found'
    case 'http_error': return 'http_error'
    case 'read_timeout': return 'timeout'
    case 'read_limit': return 'read_limit'
    case 'read_failed': return 'network'
    case 'no_static_text': return 'no_static_text'
    case 'unsupported_content_type': return 'unsupported_content_type'
    case 'pdf_no_text': return 'pdf_no_text'
    case 'pdf_extract_failed': return 'pdf_extract_failed'
    case 'pdf_tool_missing': return 'pdf_tool_missing'
    default: return 'other'
  }
}

const results = []
for (const [index, { id, question }] of selected.entries()) {
  const searches = []
  const fetches = []
  let steps = 0
  let truncated = false
  const started = performance.now()
  const startedAt = new Date().toISOString()
  const timing = { modelMs: 0, searchMs: 0, readMs: 0 }
  let toolStarted
  const session = new TerminalSession(event => {
    const { payload } = event
    if (payload.type === 'step/start') steps = payload.step
    if (payload.type === 'turn/end') truncated = payload.truncated === true
    if (payload.type === 'tool/start') {
      toolStarted = performance.now()
      const { call } = payload
      if (call.name === 'web_search') searches.push({ query: call.arguments?.query, candidates: null, error: null })
      if (call.name === 'web_fetch') fetches.push({ url: call.arguments?.url, ok: null })
    }
    if ((payload.type === 'tool/end' || payload.type === 'tool/error') && toolStarted !== undefined) {
      const bucket = payload.call.name === 'web_search' ? 'searchMs' : payload.call.name === 'web_fetch' ? 'readMs' : null
      if (bucket) timing[bucket] += performance.now() - toolStarted
      toolStarted = undefined
    }
    if (payload.type === 'tool/end') {
      const { call, output } = payload
      if (call.name === 'web_search') {
        const parsed = parseJson(output)
        const last = searches.at(-1)
        if (last) last.candidates = (parsed?.results ?? []).map(item => ({ title: item.title, url: item.url }))
      }
      if (call.name === 'web_fetch') {
        const last = fetches.at(-1)
        if (last) {
          const parsed = parseJson(output)
          last.ok = true
          last.chars = textOf(output).length
          last.title = String(parsed?.title ?? '').slice(0, 80)
        }
      }
    }
    if (payload.type === 'tool/error') {
      const { call, error, code } = payload
      if (call.name === 'web_search') { const last = searches.at(-1); if (last) { last.error = error; last.code = code ?? null } }
      if (call.name === 'web_fetch') { const last = fetches.at(-1); if (last) { last.ok = false; last.error = error; last.code = code ?? null } }
    }
  })
  const agent = new Agent({
    llm: {
      async complete(input) {
        const before = performance.now()
        try { return await modelClient.complete(input) }
        finally { timing.modelMs += performance.now() - before }
      },
    },
    plugins: [
      webPlugin({ apiKey: tavilyKey, serperApiKey: serperKey, ...(renderHosts.length ? { renderer: { allowHosts: renderHosts } } : {}) }),
      crawlPlugin({ directory: options.crawlDir, structured: true }),
    ],
    session,
    maxSteps: options.maxSteps,
    maxToolOutput: 20_000,
  })
  let answer = ''
  let error = null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`评测超时 ${options.timeoutMs / 1000} 秒`)), options.timeoutMs)
  const collector = new UsageCollector()
  try {
    answer = await withUsageCollector(collector, () => agent.run(question, controller.signal))
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  } finally {
    clearTimeout(timer)
    agent.dispose()
  }
  const rawAnswer = answer
  const inspected = inspectAnswerEvidence(answer, session.snapshot())
  const citationAudit = inspected.citationAudit
  const citationDowngrades = citationAudit.filter(item => item.status !== 'read' && item.status !== 'snippet')
  answer = inspected.answer
  const citationAuditFinal = auditAnswerCitations(answer, inspected.citations)
  for (const item of fetches) item.reason = fetchReason(item)
  const completion = completionStatus({ answer, error, truncated })
  const entry = {
    id, question, startedAt, ms: Math.round(performance.now() - started), steps,
    timing: Object.fromEntries(Object.entries(timing).map(([key, value]) => [key, Math.round(value)])),
    searches, fetches, answer, rawAnswer, error, citationAudit, citationAuditFinal, citationDowngrades,
    evidence: inspected.evidence, quoteChecks: inspected.quoteChecks, ...completion,
    usage: collector.summary(),
    modelCalls: collector.calls(),
    webUsage: summarizeWebToolUsage(session.snapshot()),
  }
  results.push(entry)
  writeFileSync(options.out, JSON.stringify(results, null, 2) + '\n')
  console.error(`\n[${index + 1}/${selected.length}] 第 ${id} 题`)
  console.error(`  搜索 ${searches.length} 次，读取 ${fetches.length} 次，步骤 ${steps}，用时 ${(entry.ms / 1000).toFixed(1)}s`)
  console.error(`  状态：${entry.valid ? '有效完成' : entry.reported ? `无效（${entry.invalidReason}）` : `未完成（${entry.invalidReason}）`}`)
  console.error(`  搜索查询：${searches.map(item => item.query).join(' | ') || '无'}`)
  const failures = fetches.filter(item => item.reason).map(item => item.reason)
  console.error(`  读取：${fetches.map(item => `${item.url} => ${item.ok ? `OK ${item.chars}ch` : item.ok === false ? `FAIL ${item.reason} ${item.error}` : '未结束'}`).join(' ; ') || '无'}`)
  if (failures.length) console.error(`  失败分类：${failures.join(', ')}`)
  console.error(`  回答（${answer.length} 字）：\n${answer.slice(0, 1200)}`)
  if (error) console.error(`  错误：${error}`)
  const audit = formatCitationAudit(citationAudit)
  if (audit) console.error(`  ${audit.replace(/\n/g, '\n  ')}`)
}

const returned = results.filter(item => item.reported).length
const valid = results.filter(item => item.valid).length
const invalid = results.filter(item => item.reported && !item.valid).length
const failed = results.length - returned
console.log(`\n完成 ${results.length} 题：有效完成 ${valid}，程序返回 ${returned}，失败或空回答 ${failed}，返回但无效 ${invalid}。`)
const invalidReasons = {}
for (const item of results) {
  if (item.reported && !item.valid) invalidReasons[item.invalidReason] = (invalidReasons[item.invalidReason] ?? 0) + 1
}
const reasonText = Object.entries(invalidReasons).map(([reason, count]) => `${reason} ${count}`).join('，')
if (reasonText) console.log(`无效原因：${reasonText}`)
console.log(`结果：${options.out}`)
console.log(`运行元数据：${metadataPath}`)
console.log(`汇总：npm run eval:summarize -- "${options.out}"`)
