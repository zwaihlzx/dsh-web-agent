import type { AgentTool, PromptSection } from '../types.ts'

export type ScopeKey = object

export interface Scope {
  readonly key: ScopeKey
  readonly parent?: Scope
  registerTool(tool: AgentTool): () => void
  registerSection(section: PromptSection): () => void
  tools(): AgentTool[]
  sections(): PromptSection[]
  dispose(): void
}

interface ScopeState {
  tools: Map<string, AgentTool>
  sections: Map<string, PromptSection>
  disposed: boolean
}

const states = new WeakMap<Scope, ScopeState>()

export function createScope(key: ScopeKey, parent?: Scope): Scope {
  const state: ScopeState = { tools: new Map(), sections: new Map(), disposed: false }

  const scope: Scope = {
    key,
    parent,
    registerTool(tool) {
      assertActive(state)
      if (state.tools.has(tool.name)) throw new Error(`工具名重复：${tool.name}`)
      state.tools.set(tool.name, tool)
      let active = true
      return () => {
        if (!active) return
        active = false
        state.tools.delete(tool.name)
      }
    },
    registerSection(section) {
      assertActive(state)
      if (state.sections.has(section.name)) throw new Error(`提示段名重复：${section.name}`)
      state.sections.set(section.name, section)
      let active = true
      return () => {
        if (!active) return
        active = false
        state.sections.delete(section.name)
      }
    },
    tools() {
      const merged = new Map<string, AgentTool>()
      for (const node of chainOf(scope)) {
        for (const tool of stateOf(node).tools.values()) merged.set(tool.name, tool)
      }
      return [...merged.values()]
    },
    sections() {
      const merged = new Map<string, PromptSection>()
      for (const node of chainOf(scope)) {
        for (const section of stateOf(node).sections.values()) merged.set(section.name, section)
      }
      return [...merged.values()]
    },
    dispose() {
      state.disposed = true
      state.tools.clear()
      state.sections.clear()
    },
  }

  states.set(scope, state)
  return scope
}

function stateOf(scope: Scope): ScopeState {
  const state = states.get(scope)
  if (!state) throw new Error('未知作用域：只能使用 createScope 创建的作用域')
  return state
}

function chainOf(scope: Scope): Scope[] {
  const chain: Scope[] = []
  for (let node: Scope | undefined = scope; node; node = node.parent) chain.unshift(node)
  return chain
}

function assertActive(state: ScopeState): void {
  if (state.disposed) throw new Error('作用域已释放，不能继续注册')
}
