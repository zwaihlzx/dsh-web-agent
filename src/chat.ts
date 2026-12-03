import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { ReadStream, WriteStream } from 'node:tty'
import { pathToFileURL } from 'node:url'
import { Agent } from './core/index.ts'
import type { Llm, SessionEvent } from './core/index.ts'
import { appendSessionEvent, createSessionRecord, loadSessionRecord, lockSessionRecord } from './core/session/store.ts'
import type { SessionRecord } from './core/session/store.ts'
import { collectToolTraces, type ToolTrace } from './core/session/trace.ts'
import { loadCliConfig, terminalText, TerminalSession, withTruncationNotice } from './cli.ts'
import { formatAnswerEvidence, formatCitationAudit, inspectAnswerEvidence } from './local-session-view.ts'
import { browseToolTrace } from './trace-browser.ts'
import { crawlPlugin } from './web/crawl/plugin.ts'
import { crawlsDirectory } from './web/crawl/store.ts'
import { webPlugin } from './web/plugin.ts'
import type { WebPluginOptions } from './web/plugin.ts'

const traceDetailLimit = 4_000
const traceStatuses = { running: '进行中', done: '已完成', error: '失败' } as const
const chatHelp = '/help 查看帮助。/trace 查看工具调用。/trace 编号 查看调用详情。/exit 退出。\n生成中 Ctrl+C 取消本轮，空闲时 Ctrl+C 退出。Ctrl+D 结束输入。'

function clipTraceDetail(text: string): string {
  return text.length > traceDetailLimit
    ? `${text.slice(0, traceDetailLimit)}\n...[内容过长，已截断]`
    : text
}

function traceRows(traces: readonly ToolTrace[]): string[] {
  return traces.map((trace, index) => `${index + 1}. ${trace.call.name} [${traceStatuses[trace.status]}]`)
}

function formatTraces(traces: readonly ToolTrace[], argument?: string): string {
  if (argument === undefined) {
    if (!traces.length) return '本次会话暂无工具调用。'
    return `工具调用：\n${traceRows(traces).join('\n')}`
  }
  if (!/^[1-9]\d*$/.test(argument)) return '错误：编号必须是正整数；用法：/trace 或 /trace 编号。'
  const index = Number(argument)
  if (!Number.isSafeInteger(index)) return '错误：编号超出支持范围。'
  const trace = traces[index - 1]
  if (!trace) return `错误：无效编号 ${argument}，本次会话共有 ${traces.length} 次工具调用。`

  const details = [
    `工具调用 #${index}`,
    `ID：${trace.call.id}`,
    `工具：${trace.call.name}`,
    `状态：${traceStatuses[trace.status]}`,
    `参数：\n${clipTraceDetail(JSON.stringify(trace.call.arguments, null, 2))}`,
  ]
  if (trace.status === 'done') details.push(`返回结果：\n${clipTraceDetail(trace.output ?? '')}`)
  else if (trace.status === 'error') details.push(`错误：\n${clipTraceDetail(trace.error ?? '')}`)
  else details.push('返回结果：尚未返回。')
  return details.join('\n')
}

export function formatToolTrace(events: readonly SessionEvent[], argument?: string): string {
  return formatTraces(collectToolTraces(events), argument)
}

export async function chat(
  config: { llm: Llm; webOptions: WebPluginOptions },
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  timeoutMs = 120_000,
  tracePath?: string,
  sessionRecord?: SessionRecord,
): Promise<void> {
  const crawl = crawlPlugin({ directory: crawlsDirectory(), structured: true })
  const session = new TerminalSession(tracePath ? (event) => {
    const { payload } = event
    appendSessionEvent(tracePath, event)
    if (payload.type === 'tool/start') {
      output.write(terminalText(`  → ${payload.call.name} ${JSON.stringify(payload.call.arguments)}\n`))
    }
    if (payload.type === 'tool/end') output.write(`  ✓ ${terminalText(payload.call.name)}\n`)
    if (payload.type === 'tool/error') output.write(terminalText(`  ✗ ${payload.call.name} ${payload.error}\n`))
  } : undefined, sessionRecord?.id, sessionRecord?.events)
  const interactive = input instanceof ReadStream && output instanceof WriteStream && process.env.TERM !== 'dumb'
  let controller: AbortController | undefined
  const interrupt = (): void => {
    if (controller) controller.abort(new Error('本轮已取消'))
    else reader.readline.close()
  }
  const openInput = () => {
    const readline = createInterface({ input, output, crlfDelay: Infinity })
    const state = { readline, lines: readline[Symbol.asyncIterator](), closed: false }
    readline.once('close', () => {
      state.closed = true
      readline.removeListener('SIGINT', interrupt)
    })
    readline.on('SIGINT', interrupt)
    readline.setPrompt('你：')
    return state
  }
  let reader = openInput()
  process.on('SIGINT', interrupt)
  output.write(`多轮聊天：${chatHelp}\n`)
  if (tracePath) output.write(`会话文件：${terminalText(tracePath)}\n`)
  reader.readline.prompt()
  try {
    while (true) {
      const { value: line, done } = await reader.lines.next()
      if (done) break
      const question = line.trim()
      if (question === '/exit') break
      if (!question) {
        if (!reader.closed) reader.readline.prompt()
        continue
      }
      const traceCommand = question.match(/^\/trace(?:\s+(.*))?$/)
      if (traceCommand) {
        const traces = collectToolTraces(session.snapshot())
        const argument = traceCommand[1]?.trim()
        if (interactive && !reader.closed && !argument && traces.length) {
          reader.readline.close()
          try {
            await browseToolTrace(input, output, traceRows(traces), index => formatTraces(traces, String(index)))
          } finally {
            if (input.destroyed || input.readableEnded || output.destroyed) break
            reader = openInput()
          }
        } else {
          output.write(terminalText(`${formatTraces(traces, argument)}\n`))
        }
        if (!reader.closed) reader.readline.prompt()
        continue
      }
      if (/^\/[a-z][a-z0-9_-]*(?:\s|$)/i.test(question)) {
        output.write(question === '/help' ? `${chatHelp}\n` : '错误：无效聊天命令。输入 /help 查看用法。\n')
        if (!reader.closed) reader.readline.prompt()
        continue
      }
      if (question.length > 2000) {
        output.write('错误：问题不能超过 2000 字符。\n')
        if (!reader.closed) reader.readline.prompt()
        continue
      }
      controller = new AbortController()
      const timer = setTimeout(() => controller?.abort(new Error(`本轮超过 ${timeoutMs / 1000} 秒，已停止`)), timeoutMs)
      let agent: Agent | undefined
      try {
        // A fresh plugin resets web budgets; the shared Session retains conversation history.
        agent = new Agent({
          llm: config.llm,
          plugins: [webPlugin(config.webOptions), crawl],
          session,
          maxSteps: 8,
          maxToolOutput: 20_000,
        })
        const raw = await agent.run(question, controller.signal)
        const result = inspectAnswerEvidence(raw, session.snapshot())
        const audit = formatCitationAudit(result.citationAudit)
        const answer = withTruncationNotice(result.answer, session)
        const display = [answer, formatAnswerEvidence(result.evidence)].filter(Boolean).join('\n\n')
        output.write(`助手：${terminalText(display)}\n`)
        if (audit) output.write(terminalText(`${audit}\n`))
      } catch (error) {
        const reason = controller.signal.aborted ? controller.signal.reason : error
        output.write(terminalText(`错误：${reason instanceof Error ? reason.message : String(reason)}\n`))
      } finally {
        clearTimeout(timer)
        agent?.dispose()
        controller = undefined
      }
      if (!reader.closed) reader.readline.prompt()
    }
  } finally {
    process.removeListener('SIGINT', interrupt)
    reader.readline.close()
  }
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`用法：npm run chat\n恢复：npm run chat -- --resume <会话ID>\n需要 DEEPSEEK_API_KEY、DEEPSEEK_MODEL、TAVILY_API_KEY，可用 .env 配置。\n每轮最多搜索 4 次、读取 5 次、模型 8 步（最后一步只作答），总时限 120 秒。\n${chatHelp}`)
    return
  }
  let resumeId: string | undefined
  if (args.length) {
    if (args.length === 2 && args[0] === '--resume' && args[1]) resumeId = args[1]
    else if (args[0] === '--resume') throw new Error('用法：npm run chat -- --resume <会话ID>')
    else throw new Error('聊天模式不接受问题参数，请启动后输入问题')
  }
  const config = loadCliConfig()
  const sessions = join(homedir(), '.dsh-web-agent', 'sessions')
  const id = resumeId ?? createSessionRecord(sessions).id
  const unlock = lockSessionRecord(sessions, id)
  try {
    const record = loadSessionRecord(sessions, id, { allowEmpty: true })
    console.log('── dsh-web-agent · WebSearch ──')
    console.log(`会话 ID：${record.id}`)
    if (resumeId) console.log(`已恢复会话：${record.id}`)
    await chat(config, process.stdin, process.stdout, 120_000, record.path, record)
  } finally {
    unlock()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(terminalText(`错误：${error instanceof Error ? error.message : String(error)}`))
    process.exitCode = 1
  })
}
