import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { Agent, OpenAICompatibleLlm, Session } from './core/index.ts'
import type { SessionEvent, SessionEventPayload } from './core/types.ts'
import { formatAnswerEvidence, formatCitationAudit, inspectAnswerEvidence } from './local-session-view.ts'
import { webPlugin } from './web/plugin.ts'

export function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
}

export function withTruncationNotice(output: string, session: Session): string {
  const last = session.snapshot().at(-1)?.payload
  return last?.type === 'turn/end' && last.truncated ? `${output}\n[回答未写完：模型输出达到长度上限，末尾内容缺失]` : output
}

export class TerminalSession extends Session {
  private readonly onEvent?: (event: SessionEvent) => void

  constructor(onEvent?: (event: SessionEvent) => void, id?: string, events: readonly SessionEvent[] = []) {
    super(id, events)
    this.onEvent = onEvent
  }

  override append(payload: SessionEventPayload): SessionEvent {
    const event = super.append(payload)
    if (this.onEvent) {
      this.onEvent(event)
      return event
    }
    if (payload.type === 'tool/start') console.error(terminalText(`[工具] ${payload.call.name}`))
    if (payload.type === 'tool/error') console.error(terminalText(`[工具失败] ${payload.error}`))
    return event
  }
}

export function loadCliConfig() {
  for (const key of ['DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL', 'TAVILY_API_KEY']) {
    if (!process.env[key]?.trim()) throw new Error(`缺少 ${key}，请按 .env.example 配置`)
  }
  const baseUrl = new URL(process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1')
  const localGateway = baseUrl.origin === 'http://127.0.0.1:3065' && /^\/v1\/?$/.test(baseUrl.pathname)
  if ((!localGateway && baseUrl.protocol !== 'https:') || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new Error('模型 API 地址须为 HTTPS 或本机 Agent2API 地址，且不能带凭据、查询参数或片段')
  }

  const renderHosts = (process.env.DSH_RENDER_HOSTS ?? '').split(',').map(value => value.trim()).filter(Boolean)
  return {
    llm: new OpenAICompatibleLlm({
      apiKey: process.env.DEEPSEEK_API_KEY!.trim(),
      model: process.env.DEEPSEEK_MODEL!.trim(),
      baseUrl: baseUrl.href,
      timeoutMs: 30_000,
      streamUsage: process.env.DSH_STREAM_USAGE === '1',
    }),
    webOptions: {
      apiKey: process.env.TAVILY_API_KEY!.trim(),
      ...(renderHosts.length ? { renderer: { allowHosts: renderHosts } } : {}),
    },
  }
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法：npm start -- "你的问题"\n或 npm start 后输入问题。\n需要 DEEPSEEK_API_KEY、DEEPSEEK_MODEL、TAVILY_API_KEY；可用项目目录下的 .env 配置。\n每次运行一个任务，最多搜索 4 次、读取 5 次、模型 8 轮（最后一步只作答）；总时限 120 秒。')
    return
  }
  const { llm, webOptions } = loadCliConfig()

  const controller = new AbortController()
  const interrupt = () => controller.abort(new Error('任务已取消'))
  process.once('SIGINT', interrupt)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    let question = args.join(' ').trim()
    if (!args.length) {
      if (!process.stdin.isTTY) throw new Error('请把问题作为命令行参数传入')
      const readline = createInterface({ input: process.stdin, output: process.stderr })
      readline.on('SIGINT', interrupt)
      try {
        question = (await readline.question('问题：', { signal: controller.signal })).trim()
      } finally {
        readline.close()
      }
    }
    if (!question || question.length > 2000) throw new Error('问题必须是 1–2000 字符的非空文本')
    timer = setTimeout(() => controller.abort(new Error('任务超过 120 秒，已停止')), 120_000)
    const agent = new Agent({
      llm,
      plugins: [webPlugin(webOptions)],
      session: new TerminalSession(),
      maxSteps: 8,
      maxToolOutput: 20_000,
    })
    try {
      const raw = await agent.run(question, controller.signal)
      const result = inspectAnswerEvidence(raw, agent.session.snapshot())
      const audit = formatCitationAudit(result.citationAudit)
      const answer = withTruncationNotice(result.answer, agent.session)
      console.log(terminalText([answer, formatAnswerEvidence(result.evidence)].filter(Boolean).join('\n\n')))
      if (audit) console.error(terminalText(audit))
    } finally {
      agent.dispose()
    }
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason
    throw error
  } finally {
    clearTimeout(timer)
    process.removeListener('SIGINT', interrupt)
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    // Avoid printing third-party response bodies, which may contain credentials or user data.
    const message = error instanceof Error ? error.message : String(error)
    console.error(terminalText(`错误：${message}`))
    process.exitCode = /取消/.test(message) ? 130 : 1
  })
}
