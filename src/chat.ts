import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { Agent } from './core/index.ts'
import type { Llm } from './core/index.ts'
import { loadCliConfig, terminalText, TerminalSession } from './cli.ts'
import { webPlugin } from './web/plugin.ts'
import type { WebPluginOptions } from './web/plugin.ts'

export async function chat(
  config: { llm: Llm; webOptions: WebPluginOptions },
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  timeoutMs = 120_000,
): Promise<void> {
  const session = new TerminalSession()
  const readline = createInterface({ input, output, crlfDelay: Infinity })
  // Start buffering immediately, including lines arriving while a turn is running.
  const lines = readline[Symbol.asyncIterator]()
  let closed = false
  readline.on('close', () => { closed = true })
  let controller: AbortController | undefined
  const interrupt = () => {
    if (controller) controller.abort(new Error('本轮已取消'))
    else readline.close()
  }
  readline.on('SIGINT', interrupt)
  process.on('SIGINT', interrupt)
  readline.setPrompt('你：')
  output.write('多轮聊天：/exit 退出；生成中 Ctrl+C 取消本轮，空闲时 Ctrl+C 退出。\n')
  readline.prompt()
  try {
    for await (const line of lines) {
      const question = line.trim()
      if (question === '/exit') break
      if (!question) {
        if (!closed) readline.prompt()
        continue
      }
      if (question.length > 2000) {
        output.write('错误：问题不能超过 2000 字符。\n')
        if (!closed) readline.prompt()
        continue
      }
      controller = new AbortController()
      const timer = setTimeout(() => controller?.abort(new Error('本轮超过 120 秒，已停止')), timeoutMs)
      let agent: Agent | undefined
      try {
        // A fresh plugin resets web budgets; the shared Session retains conversation history.
        agent = new Agent({
          llm: config.llm,
          plugins: [webPlugin(config.webOptions)],
          session,
          maxSteps: 8,
          maxToolOutput: 20_000,
        })
        output.write(`助手：${terminalText(await agent.run(question, controller.signal))}\n`)
      } catch (error) {
        const reason = controller.signal.aborted ? controller.signal.reason : error
        output.write(terminalText(`错误：${reason instanceof Error ? reason.message : String(reason)}\n`))
      } finally {
        clearTimeout(timer)
        agent?.dispose()
        controller = undefined
      }
      if (!closed) readline.prompt()
    }
  } finally {
    process.removeListener('SIGINT', interrupt)
    readline.removeListener('SIGINT', interrupt)
    readline.close()
  }
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法：npm run chat\n需要 DEEPSEEK_API_KEY、DEEPSEEK_MODEL、TAVILY_API_KEY，可用 .env 配置。\n每轮最多搜索 2 次、读取 3 页、模型 8 步，总时限 120 秒。\n/exit 退出；生成中 Ctrl+C 取消本轮；空闲时 Ctrl+C 退出；Ctrl+D 结束输入。')
    return
  }
  if (args.length) throw new Error('聊天模式不接受问题参数，请启动后输入问题')
  await chat(loadCliConfig())
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(terminalText(`错误：${error instanceof Error ? error.message : String(error)}`))
    process.exitCode = 1
  })
}
