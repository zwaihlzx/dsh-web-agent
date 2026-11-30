import type { AgentPlugin } from '../../core/index.ts'
import { loadCrawlTask } from './store.ts'
import type { CrawlEvent, PageRecord } from './types.ts'

export interface CrawlPluginOptions {
  /** 任务目录（与 CLI 的 crawlsDirectory 一致）。 */
  directory: string
  structured?: boolean
}

const CRAWL_PROMPT = `你可以查询已完成或进行中的站点抓取任务的结果。
使用 crawl_query 工具按任务 ID 查询：返回该任务抓到的详情页（标题、栏目、日期、正文摘要、附件）以及跳过和失败的页面及原因。
抓取任务由用户创建和控制。你只读取结果。
回答引用抓取结果时，只引用已成功抓取页面（sources）中的 URL，并标注来源 URL(带 PDF 页码时用 工具返回的 pages 字段),让用户可以回到原网页核对；跳过或失败的页面（problems）只用于解释缺失，不得作为来源链接。`

/**
 * 把抓取任务转成模型的工具输出。
 * 每条详情保留：标题/栏目/日期/正文前 500 字/附件；跳过和失败页面只保留 URL 与原因。
 */
export function crawlTaskToolResult(taskId: string, directory: string, structured = false): string {
  let task
  try {
    task = loadCrawlTask(directory, taskId)
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`
  }
  const start = task.events[0].payload
  if (start.type !== 'task/start') return 'Error: 损坏的任务记录'
  const results = task.events.flatMap(({ payload }) => payload.type === 'page/result' ? [payload] : [])
  const fetched = results.filter(({ record }) => record.status === 'fetched')
  const skipped = results.filter(({ record }) => record.status === 'skipped')
  const failed = results.filter(({ record }) => record.status === 'failed')
  const end = task.events.at(-1)?.payload
  if (structured) {
    const sources: { url: string; title: string; text: string; section: string; publishedAt?: string; attachments: string[] }[] = []
    const problems: { url: string; reason: string }[] = []
    const result = {
      taskId, entry: start.entry, status: end?.type === 'task/end' ? end.reason : '未结束',
      fetched: fetched.length, skipped: skipped.length, failed: failed.length, sources, problems,
    }
    for (const { record } of fetched) {
      if (record.status !== 'fetched') continue
      const { title, section, publishedAt, text, attachments } = record.content
      sources.push({ url: record.url, title, section, publishedAt, text: text.slice(0, 500), attachments: attachments.slice(0, 4) })
      if (JSON.stringify(result).length > 16_000) { sources.pop(); break }
    }
    for (const { record } of [...failed, ...skipped]) {
      if (record.status === 'fetched') continue
      problems.push({ url: record.url, reason: record.status === 'failed' ? record.code : record.reason })
      if (JSON.stringify(result).length > 18_000) { problems.pop(); break }
    }
    return JSON.stringify(result)
  }
  const lines: string[] = [
    `任务 ${taskId}`,
    `入口：${start.scope.entry}`,
    `状态：${end?.type === 'task/end' ? end.reason : '未结束'}`,
    `已抓 ${fetched.length} · 跳过 ${skipped.length} · 失败 ${failed.length}`,
  ]
  if (fetched.length) {
    lines.push('已抓取页面：')
    for (const { record } of fetched) {
      if (record.status !== 'fetched') continue
      lines.push(...describeFetched(record))
    }
  }
  if (skipped.length) {
    lines.push('跳过（原因）：')
    for (const { record } of skipped) {
      if (record.status !== 'skipped') continue
      lines.push(`- [${record.reason}] ${record.url}`)
    }
  }
  if (failed.length) {
    lines.push('失败（错误码）：')
    for (const { record } of failed) {
      if (record.status !== 'failed') continue
      lines.push(`- [${record.code}] ${record.url}:${record.error}`)
    }
  }
  return lines.join('\n')
}

function describeFetched(record: PageRecord): string[] {
  if (record.status !== 'fetched') return []
  const { content } = record
  const lines = [
    `- ${content.title}`,
    `  URL:${record.url}`,
    `  栏目：${content.section}${content.publishedAt ? ` · 日期：${content.publishedAt.slice(0, 10)}` : ''}`,
    `  正文：${content.text.slice(0, 500)}${content.text.length > 500 ? '…[已截断]' : ''}`,
  ]
  if (content.attachments.length) lines.push(`  附件：${content.attachments.join(' ')}`)
  return lines
}

/** 读取型插件：把抓取任务的存量结果暴露给 Agent 查询。 */
export function crawlPlugin(options: CrawlPluginOptions): AgentPlugin {
  return {
    name: 'crawl',
    apply(ctx) {
      ctx.registerTool({
        name: 'crawl_query',
        description: '按任务 ID 查询已抓取的详情页、跳过及失败原因。',
        parameters: {
          type: 'object',
          properties: {
            task_id: { type: 'string', description: '抓取任务页面或命令行显示的任务 ID' },
          },
          required: ['task_id'],
          additionalProperties: false,
        },
        async execute(args) {
          const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : ''
          if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(taskId)) {
            throw new Error('task_id 必须是任务 ID(字母、数字、连字符)')
          }
          return crawlTaskToolResult(taskId, options.directory, options.structured)
        },
      })
      ctx.registerSection({ name: 'crawl', order: 110, text: CRAWL_PROMPT })
    },
  }
}

export { CRAWL_PROMPT }
