// 演示与固定场景用的确定性 LLM：按工具结果驱动的小状态机。
import type { Llm, Message, ModelReply } from '../src/core/index.ts'

export interface DemoLlmPlan {
  /** 答案来源：正文（web_fetch 输出）或图片观察（read_image 输出） */
  answerSource: 'text' | 'image'
  /** 从正文/观察中提取答案的正则（第一个捕获组即答案） */
  answerPattern: RegExp
  /** 正文与图片冲突时，两条结论都提交并在最终回答并列 */
  conflict?: boolean
}

function observationsOf(json: string): { id: string; observation: string }[] {
  try {
    const parsed = JSON.parse(json) as { images?: { id: string; observation?: string }[] }
    return (parsed.images ?? []).flatMap(image => image.observation ? [{ id: image.id, observation: image.observation }] : [])
  } catch {
    return []
  }
}

export function createDemoLlm(plan: DemoLlmPlan): Llm {
  const toolMessageOf = (messages: Message[], name: string) =>
    [...messages].reverse().find(message => message.role === 'tool' && message.toolCallId &&
      messages.some(previous => previous.role === 'assistant' && previous.toolCalls?.some(call => call.id === message.toolCallId && call.name === name)))
  const contentOf = (message?: Message) => message?.content ?? ''
  const match = (text: string) => plan.answerPattern.exec(text)?.[1]
  const claimCallsOf = (messages: Message[]) =>
    messages.flatMap(message => message.role === 'assistant' ? (message.toolCalls ?? []).filter(call => call.name === 'submit_claim') : []).length
  const around = (text: string, found: string) => {
    const index = text.indexOf(found)
    return text.slice(Math.max(0, index - 15), index + found.length + 15).trim()
  }
  /** 从 web_fetch 的 JSON 输出中提取正文引文（跳过 [片段 N] 标记行）。 */
  const aroundInFetchedText = (json: string, found: string) => {
    let text = json
    try {
      const parsed = JSON.parse(json) as { text?: string }
      if (typeof parsed.text === 'string') text = parsed.text
    } catch { /* not json */ }
    const index = text.indexOf(found)
    if (index < 0) return around(json, found)
    let start = Math.max(0, index - 15)
    const newline = text.lastIndexOf('\n', index)
    if (newline >= 0 && newline > start) start = newline + 1
    return text.slice(start, index + found.length + 15).trim()
  }
  const build = (content: string, toolCalls?: ModelReply['toolCalls']): ModelReply => ({
    content,
    ...(toolCalls?.length ? { toolCalls } : {}),
  })
  return {
    async complete({ messages, tools }) {
      const last = messages.at(-1)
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
      const claimCalls = claimCallsOf(messages)
      const fromText = match(contentOf(fetchOutput))
      const image = observationsOf(contentOf(imageOutput)).find(entry => match(entry.observation))
      const observed = image && match(image.observation)

      if (plan.conflict) {
        if (fromText && claimCalls === 0 && tools.some(tool => tool.name === 'submit_claim')) {
          return build('', [{
            id: 'call-2a', name: 'submit_claim',
            arguments: { statement: '正文称截止日期是 ' + fromText, basis: 'quoted', citations: [{ sourceId: 's1', location: 1, quote: aroundInFetchedText(contentOf(fetchOutput), fromText) }] },
          }])
        }
        if (claimCalls >= 1 && !imageOutput && tools.some(tool => tool.name === 'read_image')) {
          return build('', [{ id: 'call-1b', name: 'read_image', arguments: {} }])
        }
        if (observed && claimCalls < 2 && tools.some(tool => tool.name === 'submit_claim')) {
          return build('', [{
            id: 'call-2b', name: 'submit_claim',
            arguments: { statement: '海报显示截止日期是 ' + observed, basis: 'quoted', citations: [{ sourceId: image!.id, location: 1, quote: around(image!.observation, observed), kind: 'image' }] },
          }])
        }
        if (claimCalls >= 2) {
          return build('正文称 ' + (fromText ?? '无日期') + '，海报显示 ' + (observed ?? '无日期') + '，两者冲突。')
        }
        if (claimCalls >= 1 && imageOutput) {
          return build('', [{
            id: 'call-2c', name: 'submit_claim',
            arguments: { statement: '海报内容无法核实', basis: 'deficient', reasoning: '图片无法辨认', citations: [] },
          }])
        }
      }

      if (claimCalls > 0) {
        // 已提交结论，最终作答
        const answer = plan.answerSource === 'text' ? fromText : observed
        return build('答案是 ' + (answer ?? '不能确认') + '。')
      }
      if (plan.answerSource === 'text' && fromText && tools.some(tool => tool.name === 'submit_claim')) {
        return build('', [{
          id: 'call-2', name: 'submit_claim',
          arguments: { statement: '答案是 ' + fromText, basis: 'quoted', citations: [{ sourceId: 's1', location: 1, quote: aroundInFetchedText(contentOf(fetchOutput), fromText) }] },
        }])
      }
      if (observed && tools.some(tool => tool.name === 'submit_claim')) {
        return build('', [{
          id: 'call-2', name: 'submit_claim',
          arguments: { statement: '答案是 ' + observed, basis: 'quoted', citations: [{ sourceId: image!.id, location: 1, quote: around(image!.observation, observed), kind: 'image' }] },
        }])
      }
      if (tools.some(tool => tool.name === 'read_image') && !imageOutput && plan.answerSource === 'image') {
        return build('', [{ id: 'call-1b', name: 'read_image', arguments: {} }])
      }
      if (tools.some(tool => tool.name === 'submit_claim')) {
        return build('', [{
          id: 'call-2', name: 'submit_claim',
          arguments: { statement: '答案无法核实', basis: 'deficient', reasoning: '正文与图片中都没有可确认的答案', citations: [] },
        }])
      }
      return build('不能确认。')
    },
  }
}
