// 演示与固定场景用的确定性 LLM：按工具结果驱动的小状态机。
import type { Llm, Message, ModelReply } from '../src/core/index.ts'

export interface DemoLlmPlan {
  /** 答案来源：正文（web_fetch 输出）或图片观察（read_image 输出） */
  answerSource: 'text' | 'image'
  /** 从正文/观察中提取答案的正则（第一个捕获组即答案） */
  answerPattern: RegExp
}

export function createDemoLlm(plan: DemoLlmPlan): Llm {
  const toolMessageOf = (messages: Message[], name: string) =>
    [...messages].reverse().find(message => message.role === 'tool' && message.toolCallId &&
      messages.some(previous => previous.role === 'assistant' && previous.toolCalls?.some(call => call.id === message.toolCallId && call.name === name)))
  const contentOf = (message?: Message) => message?.content ?? ''
  const match = (text: string) => plan.answerPattern.exec(text)?.[1]
  const build = (content: string, toolCalls?: ModelReply['toolCalls']): ModelReply => ({
    content,
    ...(toolCalls?.length ? { toolCalls } : {}),
  })
  return {
    async complete({ messages, tools }) {
      const last = messages.at(-1)
      // 起始轮：读取任务指定来源（由任务上下文给出，这里假定唯一读取目标）
      if (last?.role === 'user') {
        if (tools.some(tool => tool.name === 'web_fetch')) {
          const taskText = messages.find(message => message.role === 'system')?.content ?? ''
          const url = /(https?:\/\/[^\s，。；、）)]+)/.exec(taskText)?.[1]
          if (url) {
            return build('', [{ id: 'call-1', name: 'web_fetch', arguments: { url } }])
          }
        }
        return build('无法确定要读取的来源')
      }
      const fetchOutput = toolMessageOf(messages, 'web_fetch')
      const imageOutput = toolMessageOf(messages, 'read_image')
      const claimOutput = toolMessageOf(messages, 'submit_claim')
      if (claimOutput) {
        // 已提交结论，最终作答
        const answer = match(contentOf(fetchOutput)) ?? match(contentOf(imageOutput)) ?? '不能确认'
        return build('截止日期是 ' + answer + '。')
      }
      // 提交结论阶段
      const observed = match(contentOf(imageOutput))
      const fromText = match(contentOf(fetchOutput))
      if (plan.answerSource === 'text' && fromText && tools.some(tool => tool.name === 'submit_claim')) {
        const text = contentOf(fetchOutput)
        const index = text.indexOf(fromText)
        const quote = text.slice(Math.max(0, index - 15), index + fromText.length + 15).trim()
        return build('', [{
          id: 'call-2', name: 'submit_claim',
          arguments: { statement: '答案是 ' + fromText, basis: 'quoted', citations: [{ sourceId: 's1', location: 1, quote }] },
        }])
      }
      if (observed && tools.some(tool => tool.name === 'submit_claim')) {
        const imageText = contentOf(imageOutput)
        const index = imageText.indexOf(observed)
        const quote = imageText.slice(Math.max(0, index - 15), index + observed.length + 15).trim()
        return build('', [{
          id: 'call-2', name: 'submit_claim',
          arguments: { statement: '答案是 ' + observed, basis: 'quoted', citations: [{ sourceId: 'e1', location: 1, quote, kind: 'image' }] },
        }])
      }
      if (tools.some(tool => tool.name === 'read_image') && !imageOutput) {
        return build('', [{ id: 'call-1b', name: 'read_image', arguments: {} }])
      }
      if (tools.some(tool => tool.name === 'submit_claim') && !claimOutput) {
        return build('', [{
          id: 'call-2', name: 'submit_claim',
          arguments: { statement: '答案无法核实', basis: 'deficient', reasoning: '正文与图片中都没有可确认的答案', citations: [] },
        }])
      }
      return build('不能确认。')
    },
  }
}
