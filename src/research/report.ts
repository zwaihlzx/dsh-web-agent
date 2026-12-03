import type { Ledger } from './ledger.ts'
import type { ResearchRun, ResearchTask, SourceSnapshot, VerifiedCitation, VerifiedClaim } from './types.ts'
import { verifyClaim } from './verify.ts'

function plain(value: string): string {
  return value.replace(/\s+/g, ' ').trim().replace(/[\\[\]<>_*~\x60+"|]/g, '\\$&')
}

function link(label: string, address: string): string {
  const url = URL.parse(address)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return label
  return '[' + label + '](<' + url.href + '>)'
}

function citationLine(c: VerifiedCitation): string {
  const location = c.kind === 'pdf' ? '第 ' + c.location + ' 页'
    : c.kind === 'html' ? '片段 ' + c.location : '位置 ' + c.location
  const label = plain(c.sourceId) + ' ' + location
  const matched = c.status === 'matched'
  const suffix = matched ? '引文已匹配' : '未核实：' + plain(c.reason ?? '')
  return '- ' + (matched ? link(label, c.url) : label) + '「' + plain(c.quote) + '」 — ' + suffix
}

export function renderReport(
  run: ResearchRun,
  task: ResearchTask,
  snapshots: readonly SourceSnapshot[],
  claims: readonly VerifiedClaim[],
): string {
  const lines = [
    '# ' + plain(task.question), '',
    '> 运行 ' + plain(run.id) + ' · 模型 ' + plain(run.model || '—') + ' · 结束 ' + (run.finishedAt ?? '—'), '',
  ]
  if (task.timeRange) {
    const start = task.timeRange.start ?? '不限'
    const end = task.timeRange.end ?? '不限'
    lines.push('> 时间范围 ' + plain(start) + ' 至 ' + plain(end) + '（发布时间未自动提取，需人工核对来源是否在范围内）', '')
  }
  lines.push('## 结论', '')
  if (!claims.some(claim => claim.citations.some(citation => citation.status === 'matched'))) {
    lines.push('证据不足，暂无可在快照原文中定位的引文。', '')
  }
  for (const claim of claims) {
    const noMatch = !claim.citations.some(citation => citation.status === 'matched')
    lines.push('- ' + plain(claim.statement) + (noMatch ? '（证据不足）' : ''))
    for (const citation of claim.citations) lines.push('  ' + citationLine(citation))
  }
  lines.push('', '## 来源快照', '')
  if (snapshots.some(source => source.kind === 'pdf')) {
    lines.push('PDF 最多提取前 8 页的可用文字。', '')
  }
  for (const source of snapshots) {
    const label = link(plain(source.title || source.url), source.url)
    const hash = source.contentHash.slice(0, 12)
    lines.push('- ' + plain(source.id) + ' ' + label + ' · 读取于 ' + plain(source.fetchedAt) + ' · ' + source.kind + ' · ' + source.fragments.length +
      ' 个片段 · sha256 ' + hash + (source.rendered ? ' · 渲染取得' : '') + (source.previewTruncated ? ' · 模型预览已截断' : ''))
  }
  return lines.join('\n') + '\n'
}

export async function writeRunReport(ledger: Ledger, run: ResearchRun): Promise<void> {
  const { taskId, id } = run
  const task = run.task ?? await ledger.loadTask(taskId)
  const snapshots = await ledger.loadSnapshots(taskId, id)
  const byId = new Map(snapshots.map(snapshot => [snapshot.id, snapshot]))
  const claims = (await ledger.loadClaims(taskId, id)).map(claim => verifyClaim(claim, byId))
  await ledger.saveReport(taskId, id, renderReport(run, task, snapshots, claims))
}
