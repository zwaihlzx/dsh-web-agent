import { randomUUID } from 'node:crypto'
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
}

export const FINAL_STEP_NOTE = '本轮工具调用额度已用尽，不再提供任何工具。请只输出最终回答；不要输出工具调用、工具名或调用标记。'

export async function runAgentTurn(
  options: AgentLoopOptions,
  input: string,
  signal: AbortSignal,
): Promise<string> {
  const { llm, tools, session, systemPrompt, maxSteps, maxToolOutput, onDelta } = options
  const turnId = randomUUID()
  session.append({ type: 'turn/start', turnId, input })
  session.append({ type: 'message', message: { role: 'user', content: input } })

  let pendingCalls: ToolCall[] = []
  try {
    for (let step = 1; step <= maxSteps; step++) {
      signal.throwIfAborted()
      session.append({ type: 'step/start', turnId, step })
      // The last call runs without tools so the turn always ends with an answer.
      const lastStep = step === maxSteps
      const reply = await llm.complete({
        messages: modelHistory(session, systemPrompt, lastStep),
        tools: lastStep ? [] : [...tools.values()],
        signal,
        onDelta,
      })
      signal.throwIfAborted()
      const toolCalls = lastStep ? undefined : reply.toolCalls

      const assistant: Message = {
        role: 'assistant',
        content: reply.content ?? '',
        ...(toolCalls?.length ? { toolCalls } : {}),
      }
      session.append({ type: 'message', message: assistant })

      if (!toolCalls?.length) {
        const raw = reply.content ?? ''
        const answer = stripToolMarkup(raw) || (raw.trim() ? '(模型只返回了工具调用，未给出最终回答)' : '(模型未返回文本)')
        session.append({ type: 'step/end', turnId, step })
        session.append({ type: 'turn/end', turnId, output: answer, ...(reply.finishReason === 'length' ? { truncated: true as const } : {}) })
        return answer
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
export function stripToolMarkup(text: string): string {
  const withoutBlocks = text
    .replace(/<tool_calls?>[\s\S]*?<\/tool_calls?>/gi, '')
    .replace(/<\|tool_call\|>[\s\S]*?<\|\/tool_call\|>/g, '')
    .replace(/<tool_calls?>[\s\S]*$/i, '')
  return withoutBlocks
    .split('\n')
    .filter(line => !/[｜|]{2}DSML[｜|]{2}/.test(line))
    .join('\n')
    .trim()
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
