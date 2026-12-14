import type { CompletionTrace, JsonSchema, Llm, Message, ModelReply, ModelUsage, ToolCall } from '../types.ts'
import { countMessageChars, currentUsageCollector } from './usage.ts'

export interface OpenAICompatibleOptions {
  apiKey: string
  baseUrl?: string
  model?: string | null
  timeoutMs?: number
  maxTokens?: number
  /** 仅对流式请求生效：显式开启 stream_options.include_usage。网关/模型不支持时会改变请求，默认关闭。 */
  streamUsage?: boolean
}

type WireMessage = Record<string, unknown>

export class InvalidToolArgumentsError extends Error {
  readonly toolName: string

  constructor(toolName: string, reason: string) {
    super(`${reason}：${toolName}`)
    this.toolName = toolName
  }
}

export class OpenAICompatibleLlm implements Llm {
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly model: string | undefined
  private readonly timeoutMs: number
  private readonly maxTokens: number
  private readonly streamUsage: boolean

  constructor(options: OpenAICompatibleOptions) {
    this.apiKey = options.apiKey
    this.baseUrl = (options.baseUrl ?? 'https://api.deepseek.com/v1').replace(/\/$/, '')
    this.model = options.model === undefined ? 'deepseek-chat' : options.model ?? undefined
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.maxTokens = options.maxTokens ?? 2500
    this.streamUsage = options.streamUsage ?? false
  }

  async complete(input: {
    messages: Message[]
    tools: { name: string; description: string; parameters: JsonSchema }[]
    signal: AbortSignal
    onDelta?: (text: string) => void
    trace?: CompletionTrace
  }): Promise<ModelReply> {
    // Each attempt gets its own request timeout; the caller's signal remains the overall cancel/deadline.
    const streaming = input.onDelta !== undefined
    const collector = currentUsageCollector()
    const seq = collector ? collector.nextSeq() : undefined
    const counts = countMessageChars(input.messages)
    const toolSpecChars = JSON.stringify(input.tools).length
    let attempts = 0
    let succeeded = false
    let usage: ModelUsage | undefined
    let emitted = false
    const onDelta = input.onDelta
      ? (text: string) => { emitted = true; input.onDelta!(text) }
      : undefined

    try {
      for (let attempt = 1; ; attempt++) {
        attempts++
        const attemptTimeout = AbortSignal.timeout(this.timeoutMs)
        const signal = AbortSignal.any([input.signal, attemptTimeout])
        try {
          const reply = await this.request(input.messages, input.tools, signal, streaming, onDelta)
          succeeded = true
          usage = reply.usage
          return reply
        } catch (error) {
          if (input.signal.aborted) throw error
          const retryable = attemptTimeout.aborted || isTransientLlmError(error)
          if (attempt >= 2 || emitted || !retryable) throw error
          await abortableDelay(1_000, input.signal)
        }
      }
    } finally {
      if (collector && seq !== undefined) {
        collector.record({
          seq, step: input.trace?.step, kind: input.trace?.kind,
          streaming, attempts, succeeded, usage,
          chars: { system: counts.system, user: counts.user, assistant: counts.assistant, tool: counts.tool },
          toolCallArgsChars: counts.toolCallArgs, toolSpecChars, messageCount: counts.messageCount,
        })
      }
    }
  }

  private async request(
    messages: Message[],
    tools: { name: string; description: string; parameters: JsonSchema }[],
    signal: AbortSignal,
    streaming: boolean,
    onDelta: ((text: string) => void) | undefined,
  ): Promise<ModelReply> {
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          messages: messages.map(toWireMessage),
          ...(tools.length ? {
            tools: tools.map(tool => ({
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
          ...(streaming && this.streamUsage ? { stream_options: { include_usage: true } } : {}),
        }),
        signal,
      })
    } catch (error) {
      if (signal.aborted) throw error
      throw new LlmNetworkError(error)
    }

    if (!response.ok) {
      await response.body?.cancel()
      throw new LlmHttpError(response.status)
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
    let usageRaw: unknown
    let streamedToolCalls: StreamedToolCall[] = []
    let pending = ''
    try {
      while (true) {
        let chunk: Awaited<ReturnType<typeof reader.read>>
        try {
          chunk = await reader.read()
        } catch (error) {
          if (signal.aborted) throw error
          throw new LlmNetworkError(error)
        }
        if (chunk.done) break
        pending += decoder.decode(chunk.value, { stream: true })
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) {
          if (line.trim() === 'data: [DONE]') sawDone = true
          const parsed = parseSseLine(line)
          if (!parsed) continue
          // usage 可能出现在 choices 为空的独立数据块中（stream_options.include_usage）。
          if (parsed.usage !== undefined) usageRaw = parsed.usage
          if (parsed.choices?.[0]?.finish_reason) finishReason = parsed.choices[0].finish_reason
          const delta = parsed.choices?.[0]?.delta
          if (!delta) continue
          if (typeof delta.content === 'string' && delta.content) {
            deltas.push(delta.content)
            onDelta?.(delta.content)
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
    const usage = readUsage(usageRaw)
    return {
      content: deltas.join(''),
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(usage ? { usage } : {}),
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
    const usage = readUsage((data as { usage?: unknown }).usage)
    return {
      content: (message.content as string | null | undefined) ?? '',
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(typeof choice.finish_reason === 'string' ? { finishReason: choice.finish_reason } : {}),
      ...(usage ? { usage } : {}),
    }
  }
}

class LlmHttpError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`LLM 请求失败：HTTP ${status}`)
    this.status = status
  }
}

class LlmNetworkError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

function isTransientLlmError(error: unknown): boolean {
  if (error instanceof LlmNetworkError) return true
  return error instanceof LlmHttpError && (error.status === 408 || error.status === 429 || error.status >= 500)
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

interface WireToolCall {  id: string
  function: { name: string; arguments: string }
}

interface SseChunk {
  choices?: { finish_reason?: string | null; delta?: { content?: unknown; tool_calls?: unknown } }[]
  usage?: unknown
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
    .map(call => parseToolArguments(call.id, call.name, call.arguments))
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
  return parseToolArguments(call.id, call.function.name, call.function.arguments)
}

function parseToolArguments(id: string, name: string, raw: string): ToolCall {
  let args: unknown
  try {
    args = JSON.parse(raw || '{}')
  } catch {
    throw new InvalidToolArgumentsError(name, '模型返回了无法解析的工具参数')
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new InvalidToolArgumentsError(name, '工具参数必须是对象')
  }
  return { id, name, arguments: args as Record<string, unknown> }
}

/** 归一化 OpenAI 兼容 usage 字段：缺失或非法字段一律不填，绝不默认为 0；全部无效时返回 undefined。 */
function readUsage(raw: unknown): ModelUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Record<string, unknown>
  const promptTokens = nonNegativeInt(value.prompt_tokens)
  const completionTokens = nonNegativeInt(value.completion_tokens)
  const totalTokens = nonNegativeInt(value.total_tokens)
  const cachedPromptTokens = nonNegativeInt(asRecord(value.prompt_tokens_details)?.cached_tokens)
  const reasoningTokens = nonNegativeInt(asRecord(value.completion_tokens_details)?.reasoning_tokens)
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined
    && cachedPromptTokens === undefined && reasoningTokens === undefined) {
    return undefined
  }
  const usage: ModelUsage = {}
  if (promptTokens !== undefined) usage.promptTokens = promptTokens
  if (completionTokens !== undefined) usage.completionTokens = completionTokens
  if (totalTokens !== undefined) usage.totalTokens = totalTokens
  if (cachedPromptTokens !== undefined) usage.cachedPromptTokens = cachedPromptTokens
  if (reasoningTokens !== undefined) usage.reasoningTokens = reasoningTokens
  return usage
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
