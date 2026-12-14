export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  toolCallId?: string
  toolCalls?: ToolCall[]
}

export interface ModelUsage {
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  cachedPromptTokens?: number
  reasoningTokens?: number
}

/** 纯观测标注，不进请求体，不改变任何决策与行为。 */
export interface CompletionTrace {
  step?: number
  kind?: string
}

export interface ModelReply {
  content?: string
  toolCalls?: ToolCall[]
  finishReason?: string
  usage?: ModelUsage
}

export interface JsonSchema {
  type: 'object'
  properties: Record<string, JsonValue>
  required?: string[]
  additionalProperties?: boolean
}

export interface PromptSection {
  name: string
  order: number
  text: string
}

export interface ToolSpec {
  name: string
  description: string
  parameters: JsonSchema
}

export interface AgentTool extends ToolSpec {
  execute(args: Record<string, unknown>, context: { signal: AbortSignal }): Promise<string>
}

export interface Llm {
  complete(input: {
    messages: Message[]
    tools: ToolSpec[]
    signal: AbortSignal
    onDelta?: (text: string) => void
    trace?: CompletionTrace
  }): Promise<ModelReply>
}

export type SessionEventPayload =
  | { type: 'turn/start'; turnId: string; input: string }
  | { type: 'step/start'; turnId: string; step: number }
  | { type: 'message'; message: Message }
  | { type: 'tool/start'; turnId: string; step: number; call: ToolCall }
  | { type: 'tool/end'; turnId: string; step: number; call: ToolCall; output: string }
  | { type: 'tool/error'; turnId: string; step: number; call: ToolCall; error: string; code?: string }
  | { type: 'step/end'; turnId: string; step: number }
  | { type: 'turn/end'; turnId: string; output: string; truncated?: true; answerFormat?: string }
  | { type: 'turn/error'; turnId: string; error: string }

export interface SessionEvent {
  seq: number
  time: string
  payload: SessionEventPayload
}
