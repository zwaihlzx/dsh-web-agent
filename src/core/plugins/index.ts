import type { AgentTool, PromptSection } from '../types.ts'
import type { Scope } from '../scope/index.ts'

export interface PluginContext {
  registerTool(tool: AgentTool): () => void
  registerSection(section: PromptSection): () => void
}

export interface AgentPlugin {
  name: string
  apply(ctx: PluginContext): void | (() => void)
}

export function applyPlugins(plugins: readonly AgentPlugin[], scope: Scope): () => void {
  const names = new Set<string>()
  const disposers: (() => void)[] = []

  try {
    for (const plugin of plugins) {
      if (names.has(plugin.name)) throw new Error(`插件名重复：${plugin.name}`)
      names.add(plugin.name)

      const context: PluginContext = {
        registerTool(tool) {
          const dispose = scope.registerTool(tool)
          disposers.push(dispose)
          return dispose
        },
        registerSection(section) {
          const dispose = scope.registerSection(section)
          disposers.push(dispose)
          return dispose
        },
      }

      const dispose = plugin.apply(context)
      if (dispose) disposers.push(dispose)
    }
  } catch (error) {
    const errors = disposeAll(disposers)
    if (errors.length) throw new AggregateError([error, ...errors], '插件加载失败，回滚时发生错误')
    throw error
  }

  return () => {
    const errors = disposeAll(disposers)
    if (errors.length) throw new AggregateError(errors, '插件卸载失败')
  }
}

function disposeAll(disposers: (() => void)[]): unknown[] {
  const errors: unknown[] = []
  for (const dispose of disposers.splice(0).reverse()) {
    try {
      dispose()
    } catch (error) {
      errors.push(error)
    }
  }
  return errors
}
