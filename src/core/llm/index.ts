import type { JsonSchema, Llm, Message, ModelReply, ToolCall } from '../types.ts'

export interface OpenAICompatibleOptions {
  apiKey: string
  baseUrl?: string
  model?: string
  timeoutMs?: number
  maxTokens?: number
}

type WireMessage = Record<string, unknown>

export class OpenAICompatibleLlm implements Llm {
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly model: string
  private readonly timeoutMs: number
  private readonly maxTokens: number

  constructor(options: OpenAICompatibleOptions) {
    this.apiKey = options.apiKey
    this.baseUrl = (options.baseUrl ?? 'https://api.deepseek.com/v1').replace(/\/$/, '')
    this.model = options.model ?? 'deepseek-chat'
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.maxTokens = options.maxTokens ?? 1500
  }

  async complete(input: {
    messages: Message[]
    tools: { name: string; description: string; parameters: JsonSchema }[]
    signal: AbortSignal
    onDelta?: (text: string) => void
  }): Promise<ModelReply> {
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(this.timeoutMs)])
    const streaming = input.onDelta !== undefined
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        messages: input.messages.map(toWireMessage),
        ...(input.tools.length ? {
          tools: input.tools.map(tool => ({
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
          tool_choice: 'auto',
        } : {}),
        stream: streaming,
        max_tokens: this.maxTokens,
      }),
      signal,
    })

    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`LLM 请求失败：HTTP ${response.status}`)
    }

    // Some gateways ignore stream:true and answer with a plain JSON completion; accept it.
    const contentType = response.headers.get('content-type') ?? ''
    if (!streaming || !/^text\/event-stream\b/i.test(contentType)) {
      return this.parseCompletion(await response.json())
    }

    // Streaming path: accumulate deltas, forward text to the caller, and parse tool calls from streamed chunks.
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const deltas: string[] = []
    let finishReason: string | undefined
    let sawDone = false
    let streamedToolCalls: StreamedToolCall[] = []
    let pending = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        pending += decoder.decode(value, { stream: true })
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) {
          if (line.trim() === 'data: [DONE]') sawDone = true
          const chunk = parseSseLine(line)
          if (!chunk) continue
          if (chunk.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason
          const delta = chunk.choices?.[0]?.delta
          if (!delta) continue
          if (typeof delta.content === 'string' && delta.content) {
            deltas.push(delta.content)
            input.onDelta?.(delta.content)
          }
          if (Array.isArray(delta.tool_calls)) {
            streamedToolCalls = mergeStreamedToolCalls(streamedToolCalls, delta.tool_calls)
          }
        }
      }
    } finally {
      reader.releaseLock()
    }

    // A stream that ends without a finish_reason or [DONE] is a broken answer, not a complete one.
    if (!finishReason && !sawDone) {
      throw new Error('模型流式响应中断，没有可靠结束标记')
    }
    const toolCalls = finishStreamedToolCalls(streamedToolCalls)
    return {
      content: deltas.join(''),
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(finishReason ? { finishReason } : {}),
    }
  }

  private parseCompletion(data: unknown): ModelReply {
    type WireChoice = { finish_reason?: string | null; message?: { content?: unknown; tool_calls?: unknown } }
    const choice = (data as { choices?: WireChoice[] }).choices?.[0]
    const message = choice?.message
    // content 允许省略或为 null(纯工具调用消息),但出现时必须是字符串;tool_calls 存在时必须是数组。
    if (!message || typeof message !== 'object'
      || (message.content !== undefined && message.content !== null && typeof message.content !== 'string')
      || (message.tool_calls !== undefined && message.tool_calls !== null && !Array.isArray(message.tool_calls))) {
      throw new Error('LLM 响应缺少 choices[0].message 或其字段无效')
    }
    const toolCalls = ((message.tool_calls as WireToolCall[] | null | undefined) ?? []).map(parseToolCall)
    return {
      content: (message.content as string | null | undefined) ?? '',
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(typeof choice.finish_reason === 'string' ? { finishReason: choice.finish_reason } : {}),
    }
  }
}

interface WireToolCall {
  id: string
  function: { name: string; arguments: string }
}

interface SseChunk {
  choices?: { finish_reason?: string | null; delta?: { content?: unknown; tool_calls?: unknown } }[]
}

function parseSseLine(line: string): SseChunk | undefined {
  const data = line.startsWith('data:') ? line.slice(5).trim() : ''
  if (!data || data === '[DONE]') return
  try {
    const chunk = JSON.parse(data)
    return chunk && typeof chunk === 'object' ? chunk as SseChunk : undefined
  } catch { return }
}

interface StreamedToolCall {
  id: string
  name: string
  arguments: string
}

function mergeStreamedToolCalls(current: StreamedToolCall[], deltas: unknown[]): StreamedToolCall[] {
  const merged = [...current]
  for (const delta of deltas) {
    if (!delta || typeof delta !== 'object') continue
    const item = delta as { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } }
    const index = typeof item.index === 'number' ? item.index : merged.length
    if (merged[index] && typeof item.id !== 'string') {
      if (typeof item.function?.name === 'string') merged[index].name += item.function.name
      if (typeof item.function?.arguments === 'string') merged[index].arguments += item.function.arguments
      continue
    }
    merged[index] = {
      id: typeof item.id === 'string' ? item.id : merged[index]?.id ?? '',
      name: typeof item.function?.name === 'string' ? item.function.name : merged[index]?.name ?? '',
      arguments: typeof item.function?.arguments === 'string' ? item.function.arguments : merged[index]?.arguments ?? '',
    }
  }
  return merged
}

function finishStreamedToolCalls(streamed: StreamedToolCall[]): ToolCall[] {
  return streamed
    .filter(call => call.id && call.name)
    .map((call) => {
      let args: unknown
      try {
        args = JSON.parse(call.arguments || '{}')
      } catch {
        throw new Error(`模型返回了无法解析的工具参数：${call.name}`)
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error(`工具参数必须是对象：${call.name}`)
      }
      return { id: call.id, name: call.name, arguments: args as Record<string, unknown> }
    })
}

function toWireMessage(message: Message): WireMessage {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId, content: message.content }
  }
  if (message.role === 'assistant') {
    return {
      role: 'assistant',
      content: message.toolCalls?.length ? message.content || null : message.content,
      ...(message.toolCalls?.length ? {
        tool_calls: message.toolCalls.map(call => ({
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
