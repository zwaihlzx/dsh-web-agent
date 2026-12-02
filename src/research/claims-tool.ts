import type { AgentTool } from '../core/types.ts'
import { ToolExecutionError } from '../core/tools/execution-error.ts'
import { strictQuoteMatchesIn } from '../web/quote.ts'
import type { CitationRef, EvidenceClaim, SourceSnapshot } from './types.ts'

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
    description: '提交一条可核查事实。使用 web_fetch 返回的来源 ID、片段编号或 PDF 页码，并复制连续原文。',
    parameters: {
      type: 'object',
      properties: {
        statement: { type: 'string', description: '一条事实陈述' },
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
    async execute({ statement, citations }) {
      if (typeof statement !== 'string' || !statement.trim() || !Array.isArray(citations) || !citations.length) {
        throw new ToolExecutionError('invalid_claim', '请提交一条非空事实和至少一条原文引文')
      }
      const refs = citations.map(citation => readCitation(citation, snapshots))
      onClaim({ id: `c${++count}`, statement: statement.trim(), citations: refs })
      return '已记录结论'
    },
  }
}
