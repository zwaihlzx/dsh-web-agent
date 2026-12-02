import { runAgentTurn } from '../agent-loop/index.ts'
import { applyPlugins } from '../plugins/index.ts'
import { createScope } from '../scope/index.ts'
import { assembleSystemPrompt } from '../system-prompt/index.ts'
import { Session } from '../session/index.ts'
import type { AgentPlugin } from '../plugins/index.ts'
import type { Scope } from '../scope/index.ts'
import type { AgentTool, Llm, PromptSection } from '../types.ts'

export interface AgentOptions {
  llm: Llm
  tools?: AgentTool[]
  plugins?: readonly AgentPlugin[]
  scope?: Scope
  sections?: PromptSection[]
  session?: Session
  systemPrompt?: string
  maxSteps?: number
  maxToolOutput?: number
  onDelta?: (text: string) => void
  answerFormat?: string
  retryToolArgumentsFor?: string
  requireAnswer?: boolean
}

export class Agent {
  readonly session: Session
  readonly scope: Scope
  private readonly llm: Llm
  private readonly tools: AgentTool[]
  private readonly sections: PromptSection[]
  private readonly systemPrompt: string
  private readonly maxSteps: number
  private readonly maxToolOutput: number
  private readonly onDelta?: (text: string) => void
  private readonly answerFormat?: string
  private readonly retryToolArgumentsFor?: string
  private readonly requireAnswer?: boolean
  private readonly ownsScope: boolean
  private uninstallPlugins?: () => void

  constructor(options: AgentOptions) {
    this.llm = options.llm
    this.tools = options.tools ?? []
    this.session = options.session ?? new Session()
    this.systemPrompt = options.systemPrompt ?? ''
    this.sections = options.sections ?? []
    this.maxSteps = options.maxSteps ?? 8
    this.maxToolOutput = options.maxToolOutput ?? 20_000
    this.onDelta = options.onDelta
    this.answerFormat = options.answerFormat
    this.retryToolArgumentsFor = options.retryToolArgumentsFor
    this.requireAnswer = options.requireAnswer
    this.ownsScope = options.scope === undefined
    this.scope = options.scope ?? createScope(this)

    if (options.plugins?.length) {
      this.uninstallPlugins = applyPlugins(options.plugins, this.scope)
    }
  }

  run(input: string, signal = new AbortController().signal): Promise<string> {
    return runAgentTurn({
      llm: this.llm,
      tools: this.resolveTools(),
      session: this.session,
      systemPrompt: this.resolveSystemPrompt(),
      maxSteps: this.maxSteps,
      maxToolOutput: this.maxToolOutput,
      onDelta: this.onDelta,
      answerFormat: this.answerFormat,
      retryToolArgumentsFor: this.retryToolArgumentsFor,
      requireAnswer: this.requireAnswer,
    }, input, signal)
  }

  dispose(): void {
    const uninstall = this.uninstallPlugins
    this.uninstallPlugins = undefined
    try {
      uninstall?.()
    } finally {
      if (this.ownsScope) this.scope.dispose()
    }
  }

  private resolveTools(): Map<string, AgentTool> {
    const merged = new Map<string, AgentTool>()
    for (const tool of this.tools) merged.set(tool.name, tool)
    for (const tool of this.scope.tools()) merged.set(tool.name, tool)
    return merged
  }

  private resolveSystemPrompt(): string {
    const global: PromptSection[] = []
    if (this.systemPrompt) global.push({ name: 'base', order: 0, text: this.systemPrompt })
    global.push(...this.sections)
    return assembleSystemPrompt(global, this.scope)
  }
}
