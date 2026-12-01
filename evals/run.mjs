#!/usr/bin/env node
// 真实联网评测：调用付费模型与搜索 API。默认不属于 CI。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const src = pathToFileURL(join(repo, 'src')).href
const { Agent, OpenAICompatibleLlm } = await import(`${src}/core/index.ts`)
const { TerminalSession } = await import(`${src}/cli.ts`)
const { webPlugin } = await import(`${src}/web/plugin.ts`)
const { crawlPlugin } = await import(`${src}/web/crawl/plugin.ts`)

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
if (!apiKey || !model || !tavilyKey) {
  throw new Error('缺少 DEEPSEEK_API_KEY、DEEPSEEK_MODEL 或 TAVILY_API_KEY；请按 .env.example 配置后重试')
}

const rawQuestions = JSON.parse(readFileSync(options.file, 'utf8'))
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

const results = []
for (const [index, { id, question }] of selected.entries()) {
  const searches = []
  const fetches = []
  let steps = 0
  const started = Date.now()
  const session = new TerminalSession(event => {
    const { payload } = event
    if (payload.type === 'step/start') steps = payload.step
    if (payload.type === 'tool/start') {
      const { call } = payload
      if (call.name === 'web_search') searches.push({ query: call.arguments?.query, candidates: null, error: null })
      if (call.name === 'web_fetch') fetches.push({ url: call.arguments?.url, ok: null })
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
      const { call, error } = payload
      if (call.name === 'web_search') { const last = searches.at(-1); if (last) last.error = error }
      if (call.name === 'web_fetch') { const last = fetches.at(-1); if (last) { last.ok = false; last.error = error } }
    }
  })
  const agent = new Agent({
    llm: new OpenAICompatibleLlm({
      apiKey,
      model,
      baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
      timeoutMs: 30_000,
    }),
    plugins: [
      webPlugin({ apiKey: tavilyKey }),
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
  try {
    answer = await agent.run(question, controller.signal)
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  } finally {
    clearTimeout(timer)
    agent.dispose()
  }
  const entry = { id, question, startedAt: new Date(started).toISOString(), ms: Date.now() - started, steps, searches, fetches, answer, error }
  results.push(entry)
  writeFileSync(options.out, JSON.stringify(results, null, 2) + '\n')
  console.error(`\n[${index + 1}/${selected.length}] 第 ${id} 题`)
  console.error(`  搜索 ${searches.length} 次，读取 ${fetches.length} 次，步骤 ${steps}，用时 ${(entry.ms / 1000).toFixed(1)}s`)
  console.error(`  搜索查询：${searches.map(item => item.query).join(' | ') || '无'}`)
  console.error(`  读取：${fetches.map(item => `${item.url} => ${item.ok ? `OK ${item.chars}ch` : item.ok === false ? `FAIL ${item.error}` : '未结束'}`).join(' ; ') || '无'}`)
  console.error(`  回答（${answer.length} 字）：\n${answer.slice(0, 1200)}`)
  if (error) console.error(`  错误：${error}`)
}

const failed = results.filter(item => item.error || !item.answer).length
console.log(`\n完成 ${results.length} 题，${results.length - failed} 题正常返回，${failed} 题失败或为空。`)
console.log(`结果：${options.out}`)
console.log(`汇总：npm run eval:summarize -- "${options.out}"`)
