import { randomUUID } from 'node:crypto'
import { stripToolMarkup } from './core/agent-loop/index.ts'
import type { Llm, Message, ModelReply, ToolCall } from './core/types.ts'
import { webLimits } from './web/tools.ts'

export const benchModelSteps = 8

type Attempts = Record<keyof typeof webLimits, number>
type Completion = Parameters<Llm['complete']>[0]

const firstReadInstruction = '本题已有两次实际搜索，尚未尝试读取正文。' +
  '如果能从已有摘要中找到直接支持待核实事实的候选，请选择一条读取正文。' +
  '如果候选都不相关且仍有搜索额度，请围绕缺失事实做一次定向搜索。' +
  '有合适候选时，优先把最后一次搜索留给读取失败后的补查。'

const reviewInstruction = '复核原始问题与初稿：逐项核对是否答全，尤其是精确数字、日期、单位、原始出处。' +
  '只有发现一个可用新证据弥补的明确缺口才调用一个工具，有合适来源优先读取正文。' +
  '不要重复查询或读取，也不要补查并不影响答案的细节。无需补查时只写 KEEP，不要重写答案。'

function isHighRisk(question: string): boolean {
  const english = /\b(?:exact|exactly|how many|how much|deadline|which year|what date|respectively|compare|original source)\b/iu
  return /确切|精确|截止日|多少|几(?:名|人|个|月|年|日|天)|哪(?:年|月|日)|何时|单位|分别|各自|逐项|对比|误差|原始出处/u.test(question) ||
    english.test(question) ||
    (question.match(/[？?]/g)?.length ?? 0) > 1
}

function usableEvidence(message: Message | undefined, name: string): boolean {
  if (!message) return false
  try {
    const { text, results } = JSON.parse(message.content) as { text?: unknown; results?: unknown }
    if (name === 'web_search') return Array.isArray(results) && results.length > 0
    return typeof text === 'string' && Boolean(text.trim())
  } catch {
    return false
  }
}

export function createBenchReview(llm: Llm, question: string, attempts: Attempts, deadline: number) {
  const stats = { modelCalls: 0, review: 'not_needed' }
  const highRisk = isHighRisk(question)
  let promptedForFirstRead = false
  let pending: { draft: ModelReply; call: ToolCall } | undefined

  function request(input: Completion): Promise<ModelReply> {
    stats.modelCalls++
    return llm.complete(input)
  }

  async function optionalRequest(input: Completion): Promise<ModelReply | undefined> {
    const remaining = Math.min(8000, Math.floor(deadline - performance.now() - 500))
    if (remaining <= 0) return undefined
    try {
      return await request({ ...input, signal: AbortSignal.any([input.signal, AbortSignal.timeout(remaining)]) })
    } catch {
      input.signal.throwIfAborted()
      return undefined
    }
  }

  return {
    stats,
    async complete(input: Completion): Promise<ModelReply> {
      if (pending) {
        const { draft, call } = pending
        pending = undefined
        const result = input.messages.findLast(message => message.role === 'tool' && message.toolCallId === call.id)
        if (usableEvidence(result, call.name)) {
          const revised = await optionalRequest({
            ...input, tools: [], trace: { ...input.trace, kind: 'bench_revised' }, messages: [
              ...input.messages,
              { role: 'user', content: '现在回答原始问题，不再使用工具。保留初稿有依据的部分；' +
                '只在新证据直接支持时改动，不把搜索摘要当正文，证据仍不足就说明。' +
                `遵守原题要求的输出形式，不输出核查过程。\n初稿：\n${draft.content}` },
            ],
          })
          if (revised?.content && !revised.toolCalls?.length && revised.finishReason !== 'length' && stripToolMarkup(revised.content).trim()) {
            stats.review = 'revised'
            return revised
          }
        }
        stats.review = 'draft_preserved'
        return draft
      }

      let draftInput = input
      if (!promptedForFirstRead && attempts.search >= 2 && attempts.read === 0 && input.tools.some(tool => tool.name === 'web_fetch')) {
        promptedForFirstRead = true
        const [first, ...rest] = input.messages
        const messages: Message[] = first?.role === 'system'
          ? [{ ...first, content: `${first.content}\n\n${firstReadInstruction}` }, ...rest]
          : [{ role: 'system', content: firstReadInstruction }, ...input.messages]
        draftInput = { ...input, messages }
      }
      const draft = await request({ ...draftInput, trace: { ...draftInput.trace, kind: 'bench_draft' } })
      if (!highRisk || !draft.content || draft.toolCalls?.length || !stripToolMarkup(draft.content).trim()) return draft
      if (draft.finishReason === 'length') {
        stats.review = 'draft_truncated'
        return draft
      }
      const tools = input.tools.filter(({ name }) =>
        (name === 'web_search' && attempts.search < webLimits.search) || (name === 'web_fetch' && attempts.read < webLimits.read))
      if (!tools.length || stats.modelCalls + 2 > benchModelSteps || deadline - performance.now() < 35_000) {
        stats.review = 'no_reserve'
        return draft
      }
      const review = await optionalRequest({
        ...input, tools, trace: { ...input.trace, kind: 'bench_review' }, messages: [
          ...input.messages, { role: 'assistant', content: draft.content }, { role: 'user', content: reviewInstruction },
        ],
      })
      const call = review?.toolCalls?.[0]
      if (review?.toolCalls?.length !== 1 || !call || !tools.some(tool => tool.name === call.name)) {
        stats.review = review ? 'no_followup' : 'draft_preserved'
        return draft
      }
      const field = call.name === 'web_search' ? 'query' : 'url'
      const target = call.arguments[field]
      if (typeof target !== 'string' || !target.trim() || input.messages.some(message => message.toolCalls?.some(previous =>
        previous.name === call.name && typeof previous.arguments[field] === 'string' && previous.arguments[field].trim() === target.trim()))) {
        stats.review = 'no_followup'
        return draft
      }
      const followup = { ...call, id: `bench-${randomUUID()}` }
      pending = { draft, call: followup }
      stats.review = 'followup'
      return { toolCalls: [followup] }
    },
  }
}
