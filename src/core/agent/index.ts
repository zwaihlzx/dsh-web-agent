import { runAgentTurn } from '../agent-loop/index.ts'
import { Session } from '../session/index.ts'
import type { AgentTool, Llm } from '../types.ts'

export interface AgentOptions {
  llm: Llm
  tools: AgentTool[]
  session?: Session
  systemPrompt?: string
  maxSteps?: number
  maxToolOutput?: number
}

export class Agent {
  readonly session: Session
  private readonly llm: Llm
  private readonly tools: Map<string, AgentTool>
  private readonly systemPrompt: string
  private readonly maxSteps: number
  private readonly maxToolOutput: number

  constructor(options: AgentOptions) {
    this.llm = options.llm
    this.tools = new Map(options.tools.map((tool) => [tool.name, tool]))
    this.session = options.session ?? new Session()
    this.systemPrompt = options.systemPrompt ?? ''
    this.maxSteps = options.maxSteps ?? 8
    this.maxToolOutput = options.maxToolOutput ?? 20_000
  }

  run(input: string, signal = new AbortController().signal): Promise<string> {
    return runAgentTurn({
      llm: this.llm,
      tools: this.tools,
      session: this.session,
      systemPrompt: this.systemPrompt,
      maxSteps: this.maxSteps,
      maxToolOutput: this.maxToolOutput,
    }, input, signal)
  }
}
