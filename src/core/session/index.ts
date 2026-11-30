import { randomUUID } from 'node:crypto'
import type { Message, SessionEvent, SessionEventPayload } from '../types.ts'

export class Session {
  readonly id: string
  private readonly events: SessionEvent[] = []

  constructor(id: string = randomUUID(), events: readonly SessionEvent[] = []) {
    this.id = id
    this.events.push(...events.map(event => structuredClone(event)))
  }

  append(payload: SessionEventPayload): SessionEvent {
    const event: SessionEvent = {
      seq: this.events.length + 1,
      time: new Date().toISOString(),
      payload,
    }
    this.events.push(event)
    return event
  }

  history({ includeFailedTurns = true } = {}): Message[] {
    const messages: Message[] = []
    let turnStart = 0
    for (const { payload } of this.events) {
      if (payload.type === 'turn/start') turnStart = messages.length
      else if (payload.type === 'message') messages.push(payload.message)
      else if (payload.type === 'turn/error' && !includeFailedTurns) messages.length = turnStart
    }
    return messages
  }

  snapshot(): readonly SessionEvent[] {
    return this.events.map(event => structuredClone(event))
  }
}
