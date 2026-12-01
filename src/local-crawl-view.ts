import type { CrawlSummary, CrawlTask, PageRecord } from './web/crawl/types.ts'

const states: Record<string, string> = { running: '抓取中', stopped: '已停止（可继续）', completed: '完成', max_pages: '达到页数上限', timeout: '达到时限' }

const skipReasons: Record<string, string> = {
  navigation_page: '导航或列表页',
  duplicate: '链接重复或已跳转',
  out_of_scope: '超出抓取范围',
  unsupported_type: '不是 HTML 或纯文本',
  robots_disallow: '网站抓取规则禁止',
  site_rules_unavailable: '无法读取网站抓取规则',
  js_required: '需要 JavaScript 渲染',
  address_blocked: '地址不在公开范围',
}

export function crawlSummary(task: CrawlTask, running: boolean) {
  const start = task.events[0].payload
  if (start.type !== 'task/start') throw new Error('抓取任务缺少起始记录')
  const counts: CrawlSummary = { discovered: 0, fetched: 0, skipped: 0, failed: 0 }
  for (const { payload } of task.events) {
    if (payload.type === 'page/discovered') counts.discovered++
    if (payload.type === 'page/result') counts[payload.record.status]++
  }
  const last = task.events.at(-1)?.payload
  const status = last?.type === 'task/end' ? last.reason : running ? 'running' : 'stopped'
  return { id: task.id, entry: start.scope.entry, scope: start.scope, createdAt: task.events[0].time, counts, status }
}

export function crawlView(task: CrawlTask, running: boolean) {
  const pages: PageRecord[] = task.events.flatMap(({ payload }) => payload.type === 'page/result' ? [payload.record] : [])
  return { ...crawlSummary(task, running), pages }
}

/** 人读的 Markdown 报告：四态汇总、每页详情（含发现来源）、跳过与失败原因。 */
export function crawlReportMarkdown(view: ReturnType<typeof crawlView>): string {
  const lines: string[] = [`# 抓取报告 ${view.id}`, '', `入口：${view.entry}`, `状态：${states[view.status] ?? view.status}`, '']
  const { discovered, fetched, skipped, failed } = view.counts
  lines.push(`汇总：发现 ${discovered} · 已抓 ${fetched} · 跳过 ${skipped} · 失败 ${failed}`, '')
  const fetchedPages = view.pages.filter(page => page.status === 'fetched')
  if (fetchedPages.length) {
    lines.push('## 已抓取页面', '')
    for (const page of fetchedPages) {
      if (page.status !== 'fetched') continue
      const { title, section, publishedAt, text, tables, attachments } = page.content
      lines.push(`### ${title || page.url}`, '')
      lines.push(`- 网址：${page.url}`)
      if (page.canonicalUrl && page.canonicalUrl !== page.url) lines.push(`- 规范地址：${page.canonicalUrl}`)
      if (page.foundFrom) lines.push(`- 发现自：${page.foundFrom}`)
      if (section) lines.push(`- 栏目：${section}`)
      if (publishedAt) lines.push(`- 日期：${publishedAt.slice(0, 10)}`)
      for (const url of attachments) lines.push(`- 附件：${url}`)
      lines.push('', text.slice(0, 500) + (text.length > 500 ? '…[已截断]' : ''), '')
      if (tables.length) {
        lines.push('| ' + tables[0].join(' | ') + ' |', '')
        for (const row of tables.slice(1, 10)) lines.push('| ' + row.join(' | ') + ' |')
        lines.push('')
      }
    }
  }
  const skippedPages = view.pages.filter(page => page.status === 'skipped')
  if (skippedPages.length) {
    lines.push('## 跳过（带原因）', '')
    for (const page of skippedPages) {
      if (page.status !== 'skipped') continue
      lines.push(`- [${skipReasons[page.reason] ?? page.reason}] ${page.url}`)
    }
    lines.push('')
  }
  const failedPages = view.pages.filter(page => page.status === 'failed')
  if (failedPages.length) {
    lines.push('## 失败（带错误码）', '')
    for (const page of failedPages) {
      if (page.status !== 'failed') continue
      lines.push(`- [${page.code}] ${page.url}：${page.error}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}
