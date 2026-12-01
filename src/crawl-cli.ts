import { pathToFileURL } from 'node:url'
import { CrawlRunner } from './web/crawl/runner.ts'
import { crawlsDirectory, loadCrawlTask } from './web/crawl/store.ts'
import { terminalText } from './cli.ts'
import { maxCrawlPages, type CrawlEvent, type CrawlScopeSpec } from './web/crawl/types.ts'

function usage(): void {
  console.log(`用法：
  npm run crawl -- <入口URL> [--section <路径前缀>]... [--exclude <路径前缀>]... [选项]
  npm run crawl -- --resume <任务ID>
  npm run crawl -- --report <任务ID>
选项：
  --max-pages <n>       最多抓取详情页数（默认 50，最高 1000）
  --duration <秒>       总时限（默认 600）
  --delay <毫秒>        同站相邻请求最小间隔（默认 1000）
  --section <前缀>      允许的栏目路径前缀，可多次；默认同主机全站
  --exclude <前缀>      排除的路径前缀，可多次
  --browser            使用 Chrome 渲染 JavaScript 和动态翻页
运行中 Ctrl+C 停止：已保存结果立即可查，同 ID 可 --resume 继续，不会重复入库。`)
}

interface ParsedArgs {
  entry?: string
  resumeId?: string
  reportId?: string
  sections: string[]
  excludes: string[]
  maxPages?: number
  durationSec?: number
  delayMs?: number
  browser?: boolean
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = { sections: [], excludes: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--help' || arg === '-h') { usage(); process.exit(0) }
    else if (arg === '--resume' && next) { parsed.resumeId = next; i++ }
    else if (arg === '--report' && next) { parsed.reportId = next; i++ }
    else if (arg === '--section' && next) { parsed.sections.push(next); i++ }
    else if (arg === '--exclude' && next) { parsed.excludes.push(next); i++ }
    else if (arg === '--max-pages' && next) {
      parsed.maxPages = Number(next)
      if (!Number.isSafeInteger(parsed.maxPages) || parsed.maxPages < 1 || parsed.maxPages > maxCrawlPages) {
        throw new Error(`--max-pages 需要 1–${maxCrawlPages} 的整数`)
      }
      i++
    }
    else if (arg === '--duration' && next) { parsed.durationSec = Number(next); i++ }
    else if (arg === '--delay' && next) { parsed.delayMs = Number(next); i++ }
    else if (arg === '--browser') parsed.browser = true
    else if (!arg.startsWith('--')) { parsed.entry = arg }
    else throw new Error(`未知参数：${arg}`)
  }
  return parsed
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv)
  const directory = crawlsDirectory()

  if (args.reportId) {
    report(directory, args.reportId)
    return
  }

  let runner: CrawlRunner
  if (args.resumeId) {
    runner = CrawlRunner.resume({
      directory,
      id: args.resumeId,
      onProgress: progress => process.stderr.write(terminalText(`  已发现 ${progress.discovered} · 已抓 ${progress.fetched} · 跳过 ${progress.skipped} · 失败 ${progress.failed}\n`)),
    })
    console.log(`恢复任务：${runner.id}`)
  } else {
    if (!args.entry) { usage(); process.exitCode = 1; return }
    const scope: CrawlScopeSpec = {
      entry: args.entry,
      includePrefixes: args.sections,
      excludePrefixes: args.excludes,
      ...(args.browser ? { browser: true } : {}),
    }
    runner = CrawlRunner.start({
      directory,
      scope,
      budget: {
        ...(args.maxPages !== undefined ? { maxPages: args.maxPages } : {}),
        ...(args.durationSec !== undefined ? { maxDurationMs: args.durationSec * 1000 } : {}),
        ...(args.delayMs !== undefined ? { requestDelayMs: args.delayMs } : {}),
      },
      onProgress: progress => process.stderr.write(terminalText(`  已发现 ${progress.discovered} · 已抓 ${progress.fetched} · 跳过 ${progress.skipped} · 失败 ${progress.failed}\n`)),
    })
    console.log(`任务 ID:${runner.id}`)
    console.log(terminalText(`范围：${scope.entry}${scope.includePrefixes.length ? ` 栏目前缀 ${scope.includePrefixes.join(', ')}` : '（默认同主机全站）'}`))
  }

  const controller = new AbortController()
  const interrupt = () => controller.abort(new Error('已停止'))
  process.once('SIGINT', interrupt)
  try {
    const reason = await runner.run(controller.signal)
    console.log(`结束：${reasonText(reason)}`)
    console.log(`进度：已发现 ${runner.progress.discovered} · 已抓 ${runner.progress.fetched} · 跳过 ${runner.progress.skipped} · 失败 ${runner.progress.failed}`)
    console.log(`报告：npm run crawl -- --report ${runner.id}`)
  } catch (error) {
    if (controller.signal.aborted) {
      console.log('已停止。已保存结果可查看，可恢复：')
      console.log(`npm run crawl -- --resume ${runner.id}`)
    } else {
      throw error
    }
  } finally {
    process.removeListener('SIGINT', interrupt)
  }
}

function reasonText(reason: string): string {
  if (reason === 'max_pages') return '达到最大页数'
  if (reason === 'timeout') return '达到时间上限'
  return '队列清空（完成）'
}

function report(directory: string, id: string): void {
  const task = loadCrawlTask(directory, id)
  const start = task.events[0].payload
  if (start.type !== 'task/start') throw new Error('损坏的任务记录')
  console.log(`任务 ${terminalText(id)}`)
  console.log(terminalText(`入口：${start.scope.entry}`))
  console.log(`预算：最多 ${start.budget.maxPages} 页 / ${Math.round(start.budget.maxDurationMs / 1000)} 秒 / 间隔 ${start.budget.requestDelayMs} 毫秒`)
  const results = task.events.flatMap(({ payload }) => payload.type === 'page/result' ? [payload] : [])
  const fetched = results.filter(payload => payload.record.status === 'fetched')
  const skipped = results.filter(payload => payload.record.status === 'skipped')
  const failed = results.filter(payload => payload.record.status === 'failed')
  const end = task.events.at(-1)?.payload
  console.log(`状态：${end?.type === 'task/end' ? reasonText(end.reason) : '未结束（可 --resume）'}`)
  console.log(`汇总：发现 ${task.events.filter(({ payload }) => payload.type === 'page/discovered').length} · 已抓 ${fetched.length} · 跳过 ${skipped.length} · 失败 ${failed.length}`)
  console.log()
  console.log('已抓取页面：')
  for (const { record } of fetched) {
    const detail = record.status === 'fetched' ? record : undefined
    console.log(terminalText(`  [${detail?.content.publishedAt?.slice(0, 10) ?? '无日期'}] ${detail?.content.title}`))
    console.log(terminalText(`    ${record.url}`))
    if (record.foundFrom) console.log(terminalText(`    发现自：${record.foundFrom}`))
    if (detail?.content.attachments.length) console.log(terminalText(`    附件：${detail.content.attachments.join(' ')}`))
  }
  if (skipped.length) {
    console.log()
    console.log('跳过（带原因）：')
    for (const { record } of skipped) {
      const reason = record.status === 'skipped' ? record.reason : ''
      console.log(terminalText(`  [${reason}] ${record.url}`))
    }
  }
  if (failed.length) {
    console.log()
    console.log('失败（带错误码）：')
    for (const { record } of failed) {
      const fail = record.status === 'failed' ? record : undefined
      console.log(terminalText(`  [${fail?.code}] ${record.url}:${fail?.error}`))
    }
  }
}

export { main, report, crawlsDirectory }

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(terminalText(`错误：${error instanceof Error ? error.message : String(error)}`))
    process.exitCode = 1
  })
}
