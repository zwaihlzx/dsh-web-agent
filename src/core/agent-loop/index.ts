import { randomUUID } from 'node:crypto'
import type { Session } from '../session/index.ts'
import type { AgentTool, Llm, Message, ToolCall } from '../types.ts'

export interface AgentLoopOptions {
  llm: Llm
  tools: ReadonlyMap<string, AgentTool>
  session: Session
  systemPrompt: string
  maxSteps: number
  maxToolOutput: number
}

export async function runAgentTurn(
  options: AgentLoopOptions,
  input: string,
  signal: AbortSignal,
): Promise<string> {
  const { llm, tools, session, systemPrompt, maxSteps, maxToolOutput } = options
  const turnId = randomUUID()
  session.append({ type: 'turn/start', turnId, input })
  session.append({ type: 'message', message: { role: 'user', content: input } })

  try {
    for (let step = 1; step <= maxSteps; step++) {
      throwIfAborted(signal)
      session.append({ type: 'step/start', turnId, step })
      const reply = await llm.complete({
        messages: modelHistory(session, systemPrompt),
        tools: [...tools.values()],
        signal,
      })
      throwIfAborted(signal)

      const assistant: Message = {
        role: 'assistant',
        content: reply.content ?? '',
        ...(reply.toolCalls?.length ? { toolCalls: reply.toolCalls } : {}),
      }
      session.append({ type: 'message', message: assistant })

      if (!reply.toolCalls?.length) {
        const output = reply.content?.trim() || '(模型未返回文本)'
        session.append({ type: 'step/end', turnId, step })
        session.append({ type: 'turn/end', turnId, output })
        return output
      }

      for (const call of reply.toolCalls) {
        throwIfAborted(signal)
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
      }
      session.append({ type: 'step/end', turnId, step })
    }
    throw new Error(`超过最大步骤数 ${maxSteps}，任务已停止`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    session.append({ type: 'turn/error', turnId, error: message })
    throw error
  }
}

function modelHistory(session: Session, systemPrompt: string): Message[] {
  const history = session.history()
  return systemPrompt
    ? [{ role: 'system', content: systemPrompt }, ...history]
    : history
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
    session.append({ type: 'tool/error', turnId, step, call, error: message })
    return `Error: ${message}`
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new Error('任务已取消')
}
