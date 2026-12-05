import type { AgentTool } from '../core/types.ts'
import { ToolExecutionError } from '../core/tools/execution-error.ts'
import { strictQuoteMatchesIn } from '../web/quote.ts'
import type { CitationRef, ClaimBasis, EvidenceClaim, SourceSnapshot } from './types.ts'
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

export function submitClaimTool(snapshots: ReadonlyMap<string, SourceSnapshot>, onClaim: (claim: EvidenceClaim) => void): AgentTool {
  let count = 0
  return {
    name: 'submit_claim',
    description: '提交一条结论。quoted=结论直接来自原文并带逐字引文；derived=由多份来源数据推导（换算、区间比较、相容性解释）；deficient=想核实但核实不了（仅搜索摘要、正文读取失败、正文只支持部分结论）。',
    parameters: {
      type: 'object',
      properties: {
        statement: { type: 'string', description: '一条事实陈述' },
        basis: { type: 'string', enum: ['quoted', 'derived', 'deficient'], description: 'quoted=原文事实（默认）；derived=基于来源的推导；deficient=证据不足' },
        reasoning: { type: 'string', description: 'derived 必填：依次写原始数据（含数字与单位）→ 计算或比较过程 → 结果；deficient 必填：写明缺什么，如「仅搜索摘要」「正文读取失败」「正文只支持部分结论」并注明哪个来源' },
        citations: {
          type: 'array', minItems: 1,
          items: {
            type: 'object',
            properties: { sourceId: { type: 'string' }, location: { type: 'integer' }, quote: { type: 'string' } },
            required: ['sourceId', 'location', 'quote'],
            additionalProperties: false,
          },
        },
      },
      required: ['statement', 'citations'],
      additionalProperties: false,
    },
    async execute({ statement, basis, reasoning, citations }) {
      if (typeof statement !== 'string' || !statement.trim()) {
        throw new ToolExecutionError('invalid_claim', '请提交一条非空事实')
      }
      let kind: ClaimBasis
      if (basis === undefined) kind = 'quoted'
      else if (basis === 'quoted' || basis === 'derived' || basis === 'deficient') kind = basis
      else throw new ToolExecutionError('invalid_claim', 'basis 必须是 quoted/derived/deficient')
      const notes = typeof reasoning === 'string' && reasoning.trim() ? reasoning.trim() : undefined
      if (kind === 'derived' && !notes) {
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
      const refs = citations.map(citation => readCitation(citation, snapshots))
      onClaim({ id: `c${++count}`, statement: statement.trim(), citations: refs, basis: kind, ...(notes ? { reasoning: notes } : {}) })
      return '已记录结论（' + kind + '）'
    },
  }
}
