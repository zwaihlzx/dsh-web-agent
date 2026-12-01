import type { AgentTool } from '../core/types.ts'
import type { EvidenceClaim } from './types.ts'

export function submitClaimTool(onClaim: (claim: EvidenceClaim) => void): AgentTool {
  let count = 0
  return {
    name: 'submit_claim',
    description: '提交一条可核查结论：statement 为事实陈述，citations 为来源 ID、片段/页码与逐字引文。',
    parameters: {
      type: 'object',
      properties: {
        statement: { type: 'string', description: '一条事实陈述' },
        citations: { type: 'array', items: { type: 'object', properties: { sourceId: { type: 'string' }, location: { type: 'number' }, quote: { type: 'string' } }, required: ['sourceId', 'location', 'quote'] } },
      },
      required: ['statement', 'citations'],
      additionalProperties: false,
    },
    async execute(args) {
      count++
      const claim: EvidenceClaim = { id: `c${count}`, statement: String(args.statement), citations: (args.citations as { sourceId: string; location: number; quote: string }[]) }
      onClaim(claim)
      return '已记录结论'
    },
  }
}
