import type { JsonSchema, Llm, Message, ModelReply, ToolCall } from '../types.ts'

export interface OpenAICompatibleOptions {
  apiKey: string
  baseUrl?: string
  model?: string
  timeoutMs?: number
}

type WireMessage = Record<string, unknown>

export class OpenAICompatibleLlm implements Llm {
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly model: string
  private readonly timeoutMs: number

  constructor(options: OpenAICompatibleOptions) {
    this.apiKey = options.apiKey
    this.baseUrl = (options.baseUrl ?? 'https://api.deepseek.com/v1').replace(/\/$/, '')
    this.model = options.model ?? 'deepseek-chat'
    this.timeoutMs = options.timeoutMs ?? 60_000
  }

  async complete(input: {
    messages: Message[]
    tools: { name: string; description: string; parameters: JsonSchema }[]
    signal: AbortSignal
  }): Promise<ModelReply> {
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(this.timeoutMs)])
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        messages: input.messages.map(toWireMessage),
        tools: input.tools.map((tool) => ({
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          },
        })),
        tool_choice: 'auto',
        stream: false,
        max_tokens: 1500,
      }),
      signal,
    })

    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`LLM 请求失败：HTTP ${response.status}`)
    }

    const data = await response.json() as {
      choices?: { message?: { content?: string | null; tool_calls?: WireToolCall[] } }[]
    }
    const message = data.choices?.[0]?.message
    if (!message) throw new Error('LLM 响应缺少 choices[0].message')

    const toolCalls = (message.tool_calls ?? []).map(parseToolCall)
    return {
      content: message.content ?? '',
      ...(toolCalls.length ? { toolCalls } : {}),
    }
  }
}

interface WireToolCall {
  id: string
  function: { name: string; arguments: string }
}

function toWireMessage(message: Message): WireMessage {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId, content: message.content }
  }
  if (message.role === 'assistant') {
    return {
      role: 'assistant',
      content: message.content || null,
      ...(message.toolCalls?.length ? {
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      } : {}),
    }
  }
  return { role: message.role, content: message.content }
}

function parseToolCall(call: WireToolCall): ToolCall {
  let args: unknown
  try {
    args = JSON.parse(call.function.arguments || '{}')
  } catch {
    throw new Error(`模型返回了无法解析的工具参数：${call.function.name}`)
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`工具参数必须是对象：${call.function.name}`)
  }
  return {
    id: call.id,
    name: call.function.name,
    arguments: args as Record<string, unknown>,
  }
}
