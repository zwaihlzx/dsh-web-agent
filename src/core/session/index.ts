import { randomUUID } from 'node:crypto'
import type { Message, SessionEvent, SessionEventPayload } from '../types.ts'

export class Session {
  readonly id: string
  private readonly events: SessionEvent[] = []

  constructor(id = randomUUID()) {
    this.id = id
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

  history(): Message[] {
    return this.events.flatMap((event) =>
      event.payload.type === 'message' ? [event.payload.message] : [],
    )
  }

  snapshot(): readonly SessionEvent[] {
    return this.events.map((event) => structuredClone(event))
  }
}
