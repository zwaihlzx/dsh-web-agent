import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Message, ModelUsage } from '../types.ts'

/**
 * 上下文可观测性：任务级、并发隔离的模型用量采集。
 *
 * 模型请求层（OpenAICompatibleLlm）是唯一权威采集来源：每次 complete() 都从
 * AsyncLocalStorage 取当前任务的 collector，把该次逻辑调用的 usage 与字符组成推进去。
 * 上层入口（harness / research runner / eval）只在任务边界用 withUsageCollector 绑定一个
 * 局部 collector，结束读 summary —— 无全局可变状态，任务结束自然释放，顺序与并发都天然隔离。
 */

export interface RoleChars {
  system: number
  user: number
  assistant: number
  tool: number
}

/** 一次逻辑模型调用（OpenAICompatibleLlm.complete 的一次入口）。 */
export interface LlmCallRecord {
  /** 任务内逻辑调用序号，从 1 开始。 */
  seq: number
  /** agent-loop 的 step 序号（可选，仅在通过 Agent 运行时存在）。 */
  step?: number
  /** 调用类型标注：answer_retry / bench_draft / bench_review / bench_revised 等。 */
  kind?: string
  streaming: boolean
  /** 实际发出的 HTTP 请求次数（含网络重试；一次逻辑调用可能 >1）。 */
  attempts: number
  /** 是否拿到有效模型响应（含 tool_calls 或文本）。 */
  succeeded: boolean
  /** 本次调用返回的可信 usage；模型/网关未返回或响应失败时为 undefined。 */
  usage?: ModelUsage
  /** 发送给模型的消息字符组成（字符数，不是 Token）。 */
  chars: RoleChars
  /** assistant 消息里 tool_calls 参数的序列化字符数。 */
  toolCallArgsChars: number
  /** 工具定义（ToolSpec）序列化字符数。 */
  toolSpecChars: number
  messageCount: number
}

export interface UsageSummary {
  logicalCalls: number
  /** HTTP 请求总数（含重试），可能大于 logicalCalls。 */
  httpRequests: number
  succeededCalls: number
  failedCalls: number
  /** 返回了可信 usage 的调用数；覆盖率为 available / logicalCalls。 */
  usageAvailableCalls: number
  usageUnavailableCalls: number
  /** 已知累计 Token：仅对返回了 usage 的调用求和，缺失字段不推测、不填 0。 */
  knownTokens: { prompt: number; completion: number; total: number; cachedPrompt: number; reasoning: number }
  /** 单次最大输入 Token（仅统计返回了 promptTokens 的调用）；无可用数据时为 null。 */
  maxPromptTokens: number | null
  chars: RoleChars
  toolCallArgsChars: number
  toolSpecChars: number
  messageCount: number
}

export class UsageCollector {
  readonly id = randomUUID()
  private readonly records: LlmCallRecord[] = []

  /** 取下一个逻辑调用序号。 */
  nextSeq(): number {
    return this.records.length + 1
  }

  record(call: LlmCallRecord): void {
    this.records.push(call)
  }

  calls(): readonly LlmCallRecord[] {
    return this.records
  }

  summary(): UsageSummary {
    const summary: UsageSummary = {
      logicalCalls: this.records.length,
      httpRequests: 0,
      succeededCalls: 0,
      failedCalls: 0,
      usageAvailableCalls: 0,
      usageUnavailableCalls: 0,
      knownTokens: { prompt: 0, completion: 0, total: 0, cachedPrompt: 0, reasoning: 0 },
      maxPromptTokens: null,
      chars: { system: 0, user: 0, assistant: 0, tool: 0 },
      toolCallArgsChars: 0,
      toolSpecChars: 0,
      messageCount: 0,
    }
    for (const call of this.records) {
      summary.httpRequests += call.attempts
      if (call.succeeded) summary.succeededCalls++
      else summary.failedCalls++
      if (call.usage) {
        summary.usageAvailableCalls++
        summary.knownTokens.prompt += call.usage.promptTokens ?? 0
        summary.knownTokens.completion += call.usage.completionTokens ?? 0
        summary.knownTokens.total += call.usage.totalTokens ?? 0
        summary.knownTokens.cachedPrompt += call.usage.cachedPromptTokens ?? 0
        summary.knownTokens.reasoning += call.usage.reasoningTokens ?? 0
        if (typeof call.usage.promptTokens === 'number'
          && (summary.maxPromptTokens === null || call.usage.promptTokens > summary.maxPromptTokens)) {
          summary.maxPromptTokens = call.usage.promptTokens
        }
      } else {
        summary.usageUnavailableCalls++
      }
      summary.chars.system += call.chars.system
      summary.chars.user += call.chars.user
      summary.chars.assistant += call.chars.assistant
      summary.chars.tool += call.chars.tool
      summary.toolCallArgsChars += call.toolCallArgsChars
      summary.toolSpecChars += call.toolSpecChars
      summary.messageCount += call.messageCount
    }
    return summary
  }
}

const scope = new AsyncLocalStorage<UsageCollector>()

/** 取当前异步上下文中绑定的任务级 collector；未绑定（如裸调用）时返回 undefined。 */
export function currentUsageCollector(): UsageCollector | undefined {
  return scope.getStore()
}

/** 在 collector 上下文中执行一个任务；返回的 Promise 内所有模型调用都会记录到该 collector。 */
export function withUsageCollector<T>(collector: UsageCollector, run: () => Promise<T>): Promise<T> {
  return scope.run(collector, run)
}

/** 对将要发送给模型的消息做字符数统计（只读，不改变消息内容）。 */
export function countMessageChars(messages: readonly Message[]): RoleChars & { toolCallArgs: number; messageCount: number } {
  const chars: RoleChars = { system: 0, user: 0, assistant: 0, tool: 0 }
  let toolCallArgs = 0
  for (const message of messages) {
    if (message.role === 'tool') {
      chars.tool += message.content.length
      continue
    }
    if (message.toolCalls?.length) {
      for (const call of message.toolCalls) toolCallArgs += JSON.stringify(call.arguments ?? {}).length
    }
    if (message.role === 'system') chars.system += message.content.length
    else if (message.role === 'user') chars.user += message.content.length
    else chars.assistant += message.content.length
  }
  return { ...chars, toolCallArgs, messageCount: messages.length }
}
