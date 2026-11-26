import type { SessionEvent, ToolCall } from '../types.ts'

export interface ToolTrace {
  turnId: string
  call: ToolCall
  status: 'running' | 'done' | 'error'
  output?: string
  error?: string
  code?: string
}

export function collectToolTraces(events: readonly SessionEvent[]): ToolTrace[] {
  const traces: ToolTrace[] = []
  const pending = new Map<string, ToolTrace>()
  for (const { payload } of events) {
    if (payload.type === 'tool/start') {
      const trace: ToolTrace = { turnId: payload.turnId, call: payload.call, status: 'running' }
      traces.push(trace)
      pending.set(JSON.stringify([payload.turnId, payload.step, payload.call.id]), trace)
    } else if (payload.type === 'tool/end' || payload.type === 'tool/error') {
      const key = JSON.stringify([payload.turnId, payload.step, payload.call.id])
      const trace = pending.get(key)
      if (!trace) continue
      pending.delete(key)
      trace.status = payload.type === 'tool/end' ? 'done' : 'error'
      if (payload.type === 'tool/end') trace.output = payload.output
      else {
        trace.error = payload.error
        trace.code = payload.code
      }
    } else if (payload.type === 'turn/error') {
      for (const trace of pending.values()) {
        trace.status = 'error'
        trace.error = payload.error
      }
      pending.clear()
    }
  }
  return traces
}
