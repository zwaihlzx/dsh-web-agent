import { randomUUID } from 'node:crypto'
import { InvalidToolArgumentsError } from '../llm/index.ts'
import { ToolExecutionError } from '../tools/execution-error.ts'
import type { Session } from '../session/index.ts'
import type { AgentTool, Llm, Message, ToolCall } from '../types.ts'

export interface AgentLoopOptions {
  llm: Llm
  tools: ReadonlyMap<string, AgentTool>
  session: Session
  systemPrompt: string
  maxSteps: number
  maxToolOutput: number
  onDelta?: (text: string) => void
  answerFormat?: string
  retryToolArgumentsFor?: string
  requireAnswer?: boolean
}

const FINAL_STEP_NOTE = '本轮工具调用额度已用尽，不再提供任何工具。请只输出最终回答；不要输出工具调用、工具名或调用标记。'

export async function runAgentTurn(
  options: AgentLoopOptions,
  input: string,
  signal: AbortSignal,
): Promise<string> {
  const { llm, tools, session, systemPrompt, maxSteps, maxToolOutput, onDelta, answerFormat } = options
  const turnId = randomUUID()
  session.append({ type: 'turn/start', turnId, input })
  session.append({ type: 'message', message: { role: 'user', content: input } })

  const filter = onDelta ? new ToolMarkupFilter() : undefined
  const emit = filter && onDelta
    ? (text: string) => {
      const safe = filter.push(text)
      if (safe) onDelta(safe)
    }
    : onDelta

  let pendingCalls: ToolCall[] = []
  let correction: InvalidToolArgumentsError | undefined
  let retriedToolArguments = false
  try {
    for (let step = 1; step <= maxSteps; step++) {
      signal.throwIfAborted()
      session.append({ type: 'step/start', turnId, step })
      // The last call runs without tools so the turn always ends with an answer.
      const lastStep = step === maxSteps
      const messages = modelHistory(session, systemPrompt, lastStep)
      if (correction) {
        messages.push({
          role: 'user',
          content: `${correction.message}。请复用已读取的资料，用合法 JSON 对象重新调用 ${correction.toolName}。`,
        })
      }
      let reply
      try {
        reply = await llm.complete({ messages, tools: lastStep ? [] : [...tools.values()], signal, onDelta: emit, trace: { step } })
      } catch (error) {
        // The final step only answers, so a correction needs a tool-enabled step.
        if (!(error instanceof InvalidToolArgumentsError) || error.toolName !== options.retryToolArgumentsFor ||
          retriedToolArguments || step + 1 >= maxSteps || signal.aborted) throw error
        correction = error
        retriedToolArguments = true
        session.append({ type: 'step/end', turnId, step })
        continue
      }
      signal.throwIfAborted()
      const toolCalls = lastStep ? undefined : reply.toolCalls
      const toolToCorrect = correction?.toolName
      if (toolToCorrect && !toolCalls?.some(call => call.name === toolToCorrect)) {
        throw new Error(`模型未重新提交工具调用：${toolToCorrect}`)
      }
      correction = undefined

      const assistant: Message = {
        role: 'assistant',
        content: reply.content ?? '',
        ...(toolCalls?.length ? { toolCalls } : {}),
      }
      session.append({ type: 'message', message: assistant })

      if (!toolCalls?.length) {
        const raw = reply.content ?? ''
        let answer = stripToolMarkup(raw)
        let truncated = reply.finishReason === 'length'
        // One extra no-tool call can recover a gateway that answered with markup instead of text,
        // including on the final step, so the turn ends with a real answer rather than a placeholder.
        if (!answer && !signal.aborted && reply.finishReason !== 'length') {
          // The first attempt may have left the filter mid-markup; start the retry stream clean.
          filter?.reset()
          const retry = await llm.complete({
            messages: [
              ...modelHistory(session, systemPrompt, true),
              { role: 'user', content: '请只输出最终回答，不要输出任何工具调用、工具名或调用标记。' },
            ],
            tools: [],
            signal,
            onDelta: emit,
            trace: { step, kind: 'answer_retry' },
          })
          answer = stripToolMarkup(retry.content ?? '')
          truncated = retry.finishReason === 'length'
        }
        const flushed = filter?.flush()
        if (flushed) onDelta?.(flushed)
        if (!answer && options.requireAnswer) {
          throw new Error(truncated ? '模型输出达到长度上限，未生成最终回答' : '模型未生成最终回答')
        }
        const finalAnswer = answer || (raw.trim() ? '(模型只返回了工具调用，未给出最终回答)' : '(模型未返回文本)')
        session.append({ type: 'step/end', turnId, step })
        session.append({
          type: 'turn/end', turnId, output: finalAnswer,
          ...(truncated ? { truncated: true as const } : {}),
          ...(answerFormat ? { answerFormat } : {}),
        })
        return finalAnswer
      }

      pendingCalls = [...toolCalls]
      for (const call of toolCalls) {
        signal.throwIfAborted()
        const output = await executeTool(
          { session, tools, maxToolOutput },
          turnId,
          step,
          call,
          signal,
        )
        session.append({
          type: 'message',
          message: { role: 'tool', content: output, toolCallId: call.id },
        })
        pendingCalls.shift()
      }
      session.append({ type: 'step/end', turnId, step })
    }
    throw new Error(`超过最大步骤数 ${maxSteps}，任务已停止`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // Keep tool-call pairs complete in the saved record.
    for (const call of pendingCalls) {
      session.append({
        type: 'message',
        message: { role: 'tool', toolCallId: call.id, content: `Error: 本轮已停止，工具未完成：${message}` },
      })
    }
    session.append({ type: 'turn/error', turnId, error: message })
    throw error
  }
}

function modelHistory(session: Session, systemPrompt: string, finalStep: boolean): Message[] {
  // The stored assistant message keeps the raw gateway output for audit; the model only sees it
  // cleaned, otherwise leaked tool markup gets echoed back and can derail the next turn.
  const history = session.history({ includeFailedTurns: false }).map((message) => {
    if (message.role !== 'assistant') return message
    return { ...message, content: stripToolMarkup(message.content) }
  })
  const prompt = finalStep
    ? [systemPrompt, FINAL_STEP_NOTE].filter(Boolean).join('\n\n')
    : systemPrompt
  return prompt
    ? [{ role: 'system', content: prompt }, ...history]
    : history
}

// Some gateways emit tool-call markup as plain text when no tools are offered.
// DSML appears with one or two full-width/half-width bars depending on the gateway.
export function stripToolMarkup(text: string): string {
  const withoutBlocks = text
    .replace(/<[｜|]+DSML[｜|]+\s*calls>[\s\S]*?<\/[｜|]+DSML[｜|]+\s*calls>/gi, '')
    .replace(/<[｜|]+DSML[｜|]+\s*invoke\b[\s\S]*?<\/[｜|]+DSML[｜|]+\s*invoke>/gi, '')
    .replace(/<[｜|]+DSML[｜|]+[\s\S]*$/i, '')
    .replace(/<tool_calls?>[\s\S]*?<\/tool_calls?>/gi, '')
    .replace(/<\|tool_call\|>[\s\S]*?<\|\/tool_call\|>/g, '')
    .replace(/<tool_calls?>[\s\S]*$/i, '')
  return withoutBlocks
    .split('\n')
    .filter(line => !/[｜|]+DSML[｜|]+/.test(line))
    .join('\n')
    .trim()
}

const markupStart = /<tool_calls?[^>]*>|<\|tool_call\|>|<[｜|]+DSML[｜|]+/i
const toolEnd = /<\/tool_calls?>|<\/\|tool_call\|>/i
const dsmlEnd = /<\/[｜|]+DSML[｜|]+\s*calls>/i
const toolStartPrefixes = ['<tool_calls', '<tool_call', '<|tool_call|>']

function pendingMarkupStart(text: string): number {
  const index = text.lastIndexOf('<')
  if (index < 0) return text.length
  const tail = text.slice(index)
  if (toolStartPrefixes.some(prefix => prefix.startsWith(tail.toLowerCase()))) return index
  if (/^<tool_calls?\b[^>]*$/i.test(tail)) return index
  if (/^<[｜|]*d?s?m?l?[｜|]*$/i.test(tail)) return index
  return text.length
}

/** Hold back partial tool markup so streamed text never shows it to the user. */
export class ToolMarkupFilter {
  private text = ''
  private dropBuffer = ''
  private mode: 'tool' | 'dsml' | undefined

  push(chunk: string): string {
    this.text += chunk
    let output = ''
    for (;;) {
      if (this.mode) {
        this.dropBuffer += this.text
        this.text = ''
        const match = (this.mode === 'dsml' ? dsmlEnd : toolEnd).exec(this.dropBuffer)
        if (!match) {
          this.dropBuffer = this.dropBuffer.slice(-64)
          return output
        }
        this.text = this.dropBuffer.slice(match.index + match[0].length)
        this.dropBuffer = ''
        this.mode = undefined
        continue
      }
      const match = markupStart.exec(this.text)
      if (match) {
        output += this.text.slice(0, match.index)
        this.text = this.text.slice(match.index + match[0].length)
        this.mode = /DSML/i.test(match[0]) ? 'dsml' : 'tool'
        continue
      }
      const hold = pendingMarkupStart(this.text)
      output += this.text.slice(0, hold)
      this.text = this.text.slice(hold)
      return output
    }
  }

  flush(): string {
    if (this.mode) {
      this.text = ''
      this.dropBuffer = ''
      return ''
    }
    const hold = pendingMarkupStart(this.text)
    const output = this.text.slice(0, hold)
    this.text = ''
    return output
  }

  /** Discard held text and drop state, e.g. when a retry starts a fresh stream. */
  reset(): void {
    this.text = ''
    this.dropBuffer = ''
    this.mode = undefined
  }
}

async function executeTool(
  context: Pick<AgentLoopOptions, 'session' | 'tools' | 'maxToolOutput'>,
  turnId: string,
  step: number,
  call: ToolCall,
  signal: AbortSignal,
): Promise<string> {
  const { session, tools, maxToolOutput } = context
  session.append({ type: 'tool/start', turnId, step, call })
  const tool = tools.get(call.name)
  if (!tool) {
    const error = `未知工具：${call.name}`
    session.append({ type: 'tool/error', turnId, step, call, error })
    return `Error: ${error}`
  }

  try {
    const output = await tool.execute(call.arguments, { signal })
    const clipped = output.length > maxToolOutput
      ? `${output.slice(0, maxToolOutput)}\n...[工具输出已截断]`
      : output
    session.append({ type: 'tool/end', turnId, step, call, output: clipped })
    return clipped
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = error instanceof ToolExecutionError ? error.code : undefined
    session.append({ type: 'tool/error', turnId, step, call, error: message, ...(code ? { code } : {}) })
    return `Error: ${message}`
  }
}
