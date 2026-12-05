import type { Ledger } from './ledger.ts'
import type { ImageEvidence, ResearchRun, ResearchTask, SourceSnapshot, VerifiedCitation, VerifiedClaim } from './types.ts'
import { verifyClaimsAsync } from './verify.ts'

function plain(value: string): string {
  return value.replace(/\s+/g, ' ').trim().replace(/[\\[\]<>_*~\x60+"|]/g, '\\$&')
}

function link(label: string, address: string): string {
  const url = URL.parse(address)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return label
  return '[' + label + '](<' + url.href + '>)'
}

function citationLine(c: VerifiedCitation): string {
  if (c.citationKind === 'image') {
    const label = '[图 ' + plain(c.sourceId) + '](' + (c.file ?? 'images/' + c.sourceId) + ')'
    const suffix = c.status === 'image_verified' ? '完整性检查通过'
      : '未核实：' + plain(c.reason ?? '')
    return '- ' + label + '「' + plain(c.quote) + '」 — ' + suffix
  }
  const location = c.kind === 'pdf' ? '第 ' + c.location + ' 页'
    : c.kind === 'html' ? '片段 ' + c.location : '位置 ' + c.location
  const label = plain(c.sourceId) + ' ' + location
  const matched = c.status === 'matched'
  const suffix = matched ? '引文已匹配' : '未核实：' + plain(c.reason ?? '')
  return '- ' + (matched ? link(label, c.url) : label) + '「' + plain(c.quote) + '」 — ' + suffix
}

const fetchFailLabel: Record<string, string> = {
  site_blocked: 'robots 禁止', host_not_allowed: '白名单外', redirect_blocked: '跳转被禁止',
  site_rules_unavailable: 'robots 无法确认', source_not_found: '404', http_error: 'HTTP 错误',
  read_timeout: '读取超时', read_limit: '读取预算用尽', read_failed: '连接失败',
  no_static_text: '无静态正文', unsupported_content_type: '类型不支持', pdf_no_text: 'PDF 无文字',
  pdf_extract_failed: 'PDF 提取失败', pdf_tool_missing: '缺少 PDF 工具', address_blocked: '地址校验拒绝',
  page_too_large: '超过大小限制', redirect_limit: '跳转过多',
}

export function renderReport(
  run: ResearchRun,
  task: ResearchTask,
  snapshots: readonly SourceSnapshot[],
  claims: readonly VerifiedClaim[],
  images: readonly ImageEvidence[] = [],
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
  if (run.fetches.length) {
    lines.push('## 资料获取', '')
    for (const fetch of run.fetches) {
      if (fetch.ok) {
        lines.push('- 已读 ' + plain(fetch.url))
      } else {
        const label = fetch.code ? fetchFailLabel[fetch.code] ?? fetch.code : '失败'
        lines.push('- 未读到 ' + plain(fetch.url) + '（' + label + '）' + (fetch.reason ? '：' + plain(fetch.reason) : ''))
      }
    }
    lines.push('')
  }
  lines.push('## 结论', '')
  const hasVerified = (claim: VerifiedClaim) =>
    claim.citations.some(citation => citation.status === 'matched' || citation.status === 'image_verified')
  if (!claims.some(hasVerified)) {
    lines.push('证据不足，暂无可在快照原文或图像证据中定位的引文。', '')
  }
  for (const claim of claims) {
    const noMatch = !hasVerified(claim)
    const tag = claim.basis === 'derived' ? '（推导）'
      : claim.basis === 'deficient' ? '（证据不足）'
        : noMatch ? '（证据不足）' : ''
    lines.push('- ' + plain(claim.statement) + tag)
    if (claim.basis === 'derived' && claim.reasoning) lines.push('  推导：' + plain(claim.reasoning))
    if (claim.basis === 'deficient' && claim.reasoning) lines.push('  缺少：' + plain(claim.reasoning))
    for (const citation of claim.citations) lines.push('  ' + citationLine(citation))
  }
  if (images.length) {
    lines.push('', '## 图像证据', '')
    for (const image of images) {
      const status = image.visionStatus === 'observed' ? '已识别 · ' + plain(image.observation ?? '')
        : image.visionStatus === 'failed' ? '识别失败 · ' + plain(image.visionError ?? '')
          : '已采集未识别'
      lines.push('- ' + plain(image.id) + ' [本地图像](' + image.file + ') · 图像来源 ' + plain(image.imageUrl) +
        ' · 来自 ' + plain(image.pageUrl) + ' · sha256 ' + image.sha256.slice(0, 12) +
        ' · ' + status + (image.visionModel ? ' · 模型 ' + plain(image.visionModel) : '') +
        ' · 采集于 ' + plain(image.capturedAt))
    }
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

export async function writeRunReport(ledger: Ledger, run: ResearchRun): Promise<VerifiedClaim[]> {
  const { taskId, id } = run
  const task = run.task ?? await ledger.loadTask(taskId)
  const snapshots = await ledger.loadSnapshots(taskId, id)
  const byId = new Map(snapshots.map(snapshot => [snapshot.id, snapshot]))
  const imageEvidence = await ledger.loadImageEvidence(taskId, id)
  const claims = await verifyClaimsAsync(
    await ledger.loadClaims(taskId, id),
    byId,
    new Map(imageEvidence.map(image => [image.id, image])),
    file => ledger.loadImageFile(taskId, id, file),
  )
  await ledger.saveReport(taskId, id, renderReport(run, task, snapshots, claims, imageEvidence))
  return claims
}
