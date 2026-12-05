import type { AgentTool } from '../core/types.ts'
import { ToolExecutionError } from '../core/tools/execution-error.ts'
import { strictQuoteMatchesIn } from '../web/quote.ts'
import type { CitationRef, ClaimBasis, EvidenceClaim, ImageEvidence, SourceSnapshot } from './types.ts'

function readImageCitation(input: unknown, images: ReadonlyMap<string, ImageEvidence>): CitationRef {
  if (!input || typeof input !== 'object') throw new ToolExecutionError('invalid_claim', '每条引文必须是对象')
  const { sourceId, quote } = input as Record<string, unknown>
  const evidence = typeof sourceId === 'string' ? images.get(sourceId) : undefined
  if (!evidence) throw new ToolExecutionError('invalid_claim', '请使用 read_image 返回的证据编号（如 e1）作为 sourceId')
  if (evidence.visionStatus !== 'observed' || typeof quote !== 'string' ||
    !quote.trim() || !strictQuoteMatchesIn(evidence.observation ?? '', quote)) {
    throw new ToolExecutionError('invalid_claim', '请从 ' + evidence.id + ' 的已保存图像观察中复制连续原文')
  }
  return { sourceId: evidence.id, location: 1, quote: quote.trim(), kind: 'image' }
}
function readCitation(input: unknown, snapshots: ReadonlyMap<string, SourceSnapshot>): CitationRef {
  if (!input || typeof input !== 'object') throw new ToolExecutionError('invalid_claim', '每条引文必须是对象')
  const { sourceId, location, quote } = input as Record<string, unknown>
  const source = typeof sourceId === 'string' ? snapshots.get(sourceId) : undefined
  if (!source) throw new ToolExecutionError('invalid_claim', '请使用本次 web_fetch 返回的 sourceId')
  if (typeof location !== 'number' || !Number.isSafeInteger(location)) {
    throw new ToolExecutionError('invalid_claim', '位置必须使用该来源返回的片段编号或 PDF 页码')
  }
  const fragment = source.fragments.find(fragment => fragment.index === location)
  if (!fragment) throw new ToolExecutionError('invalid_claim', '位置必须使用该来源返回的片段编号或 PDF 页码')
  if (typeof quote !== 'string' || !quote.trim()) {
    throw new ToolExecutionError('invalid_claim', 'quote 必须是非空的原文引文')
  }
  if (!strictQuoteMatchesIn(fragment.text, quote)) {
    const label = source.kind === 'pdf' ? '第 ' + location + ' 页' : '片段 ' + location
    throw new ToolExecutionError('invalid_claim', source.id + ' ' + label + ' 找不到逐字引文，请从该位置复制连续原文')
  }
  return { sourceId: source.id, location, quote: quote.trim() }
}

function compareReportedIntervals(value: unknown): { statement: string; reasoning: string } {
  const input = value as { unit?: unknown; measurements?: unknown } | null
  if (typeof input?.unit !== 'string' || !input.unit.trim() || !Array.isArray(input.measurements) || input.measurements.length !== 2) {
    throw new ToolExecutionError('invalid_claim', '区间比较需要同一单位和两组原始测量值')
  }
  const unit = input.unit.trim()
  const [first, second] = input.measurements.map((measurement) => {
    const { label, center, margin, qualifier } = (measurement ?? {}) as Record<string, unknown>
    if (typeof label !== 'string' || !label.trim() || typeof center !== 'number' || !Number.isFinite(center) ||
      typeof margin !== 'number' || !Number.isFinite(margin) || margin < 0 ||
      !Number.isFinite(center - margin) || !Number.isFinite(center + margin)) {
      throw new ToolExecutionError('invalid_claim', '每组测量需要名称、有限中心值和非负的已报告不确定度')
    }
    return {
      label: label.trim(), center, margin, low: center - margin, high: center + margin,
      qualifier: typeof qualifier === 'string' && qualifier.trim() ? '（' + qualifier.trim() + '）' : '',
    }
  })
  const format = (n: number) => String(Number(n.toPrecision(12)))
  const range = (entry: typeof first) => format(entry.low) + '–' + format(entry.high) + ' ' + unit
  const overlaps = first.low <= second.high && second.low <= first.high
  return {
    statement: first.label + '的报告区间为 ' + range(first) + '，' + second.label + '为 ' + range(second) +
      '。两个报告区间' + (overlaps ? '重叠。' : '不重叠。'),
    reasoning: [first, second].map((entry) => {
      const center = format(entry.center)
      const margin = format(entry.margin)
      return entry.label + '报告 ' + center + ' ± ' + margin + ' ' + unit + entry.qualifier +
        '。按已报告的幅度各加减一次：' + center + ' − ' + margin + ' = ' + format(entry.low) +
        '，' + center + ' + ' + margin + ' = ' + format(entry.high) + '，区间 ' + range(entry) + '。'
    }).join(' ') + '按各来源报告的范围比较，不换算置信水平。',
  }
}

export function submitClaimTool(
  snapshots: ReadonlyMap<string, SourceSnapshot>,
  onClaim: (claim: EvidenceClaim) => void,
  images: ReadonlyMap<string, ImageEvidence> = new Map(),
): AgentTool {
  let count = 0
  return {
    name: 'submit_claim',
    description: '提交一条结论。quoted=结论直接来自原文并带逐字引文；derived=由多份来源数据推导（换算、区间比较、相容性解释）；deficient=想核实但核实不了（仅搜索摘要、正文读取失败、正文只支持部分结论）。图像证据用 kind=image 的引文。',
    parameters: {
      type: 'object',
      properties: {
        statement: { type: 'string', description: '一条事实陈述' },
        basis: { type: 'string', enum: ['quoted', 'derived', 'deficient'], description: 'quoted=原文事实（默认）；derived=基于来源的推导；deficient=证据不足' },
        reasoning: { type: 'string', description: 'derived 必填：依次写原始数据（含数字与单位）→ 计算或比较过程 → 结果；deficient 必填：写明缺什么，如「仅搜索摘要」「正文读取失败」「正文只支持部分结论」并注明哪个来源' },
        intervalComparison: {
          type: 'object',
          description: '比较两个来源报告的 ± 区间时必填；程序计算上下界和重叠。先统一单位与正负口径。',
          properties: {
            unit: { type: 'string' },
            measurements: {
              type: 'array', minItems: 2, maxItems: 2,
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  center: { type: 'number' },
                  margin: { type: 'number', description: '填原文 ± 后的数值；3σ 等标记仅填 qualifier' },
                  qualifier: { type: 'string', description: '来源原有不确定度说明，如 3σ' },
                },
                required: ['label', 'center', 'margin'], additionalProperties: false,
              },
            },
          },
          required: ['unit', 'measurements'], additionalProperties: false,
        },
        citations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              sourceId: { type: 'string' },
              location: { type: 'integer' },
              quote: { type: 'string' },
              kind: { type: 'string', enum: ['text', 'image'], description: 'image=图像证据引用：sourceId 填 read_image 返回的证据编号（如 e1），location 忽略填 1，quote 填图片观察要点' },
            },
            required: ['sourceId', 'location', 'quote'],
            additionalProperties: false,
          },
        },
      },
      required: ['statement', 'citations'],
      additionalProperties: false,
    },
    async execute({ statement, basis, reasoning, citations, intervalComparison }) {
      if (typeof statement !== 'string' || !statement.trim()) {
        throw new ToolExecutionError('invalid_claim', '请提交一条非空事实')
      }
      let kind: ClaimBasis
      if (basis === undefined) kind = 'quoted'
      else if (basis === 'quoted' || basis === 'derived' || basis === 'deficient') kind = basis
      else throw new ToolExecutionError('invalid_claim', 'basis 必须是 quoted/derived/deficient')
      const notes = typeof reasoning === 'string' && reasoning.trim() ? reasoning.trim() : undefined
      if (intervalComparison !== undefined && kind !== 'derived') {
        throw new ToolExecutionError('invalid_claim', '只有 derived 可以提供 intervalComparison')
      }
      const comparison = intervalComparison === undefined ? undefined : compareReportedIntervals(intervalComparison)
      if (kind === 'derived' && !notes && !comparison) {
        throw new ToolExecutionError('invalid_claim', 'derived 结论必须用 reasoning 依次写原始数据（含单位）、计算或比较过程和结果')
      }
      if (kind === 'deficient' && !notes) {
        throw new ToolExecutionError('invalid_claim', 'deficient 结论必须用 reasoning 说明缺什么（仅搜索摘要/正文读取失败/正文只支持部分结论）')
      }
      if (kind === 'deficient') {
        onClaim({ id: `c${++count}`, statement: statement.trim(), citations: [], basis: kind, reasoning: notes })
        return '已记录证据不足项'
      }
      if (!Array.isArray(citations) || !citations.length) {
        throw new ToolExecutionError('invalid_claim', 'quoted/derived 结论需要至少一条引文')
      }
      const refs = citations.map((citation) => {
        const kind = (citation as { kind?: string } | null)?.kind
        return kind === 'image' ? readImageCitation(citation, images) : readCitation(citation, snapshots)
      })
      const derivedNotes = comparison?.reasoning ?? notes
      onClaim({
        id: `c${++count}`, statement: comparison?.statement ?? statement.trim(), citations: refs,
        basis: kind, ...(derivedNotes ? { reasoning: derivedNotes } : {}),
      })
      return comparison ? '已计算并记录结论：' + comparison.statement : '已记录结论（' + kind + '）'
    },
  }
}
