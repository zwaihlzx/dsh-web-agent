import type { ResearchRun, ResearchTask, SourceSnapshot, VerifiedCitation, VerifiedClaim } from './types.ts'

const statusText = { matched: '引文已匹配', not_found: '未核实', no_location: '未核实', unknown_source: '未核实' } as const

function citationLine(c: VerifiedCitation): string {
  const base = c.status === 'matched' ? `[${c.location}](<${c.url}>)「${c.quote}」` : `[${c.location}]「${c.quote}」`
  const suffix = c.status === 'matched' ? statusText.matched : `${statusText[c.status]}：${c.reason ?? ''}`
  return `- ${base} — ${suffix}`
}

export function renderReport(
  run: ResearchRun,
  task: ResearchTask,
  snapshots: readonly SourceSnapshot[],
  claims: readonly VerifiedClaim[],
): string {
  const lines: string[] = []
  lines.push(`# ${task.question}`, '')
  lines.push(`> 运行 ${run.id} · 模型 ${run.model || '—'} · 结束 ${run.finishedAt ?? run.startedAt}`, '')
  lines.push('## 结论', '')
  for (const claim of claims) {
    lines.push(`- ${claim.statement}`)
    for (const c of claim.citations) lines.push(`  ${citationLine(c)}`)
  }
  lines.push('', '## 来源快照', '')
  for (const s of snapshots) {
    const hash = s.contentHash.slice(0, 12)
    lines.push(`- [${s.title || s.url}](<${s.url}>) · ${s.kind} · ${s.fragments.length} 个片段 · sha256 ${hash}${s.truncated ? ' · 已截断' : ''}`)
    if (task.timeRange && !s.publishedAt) lines.push('  ⚠ 发布日期未知，不能证明发生在范围内')
  }
  return `${lines.join('\n')}\n`
}
