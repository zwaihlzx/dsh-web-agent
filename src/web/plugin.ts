import type { AgentPlugin } from '../core/index.ts'
import { WEB_PROMPT } from './prompt.ts'
import { createWebTools } from './tools.ts'

export type WebPluginOptions = Parameters<typeof createWebTools>[0]

export function webPlugin(options: WebPluginOptions): AgentPlugin {
  return {
    name: 'web',
    apply(ctx) {
      for (const tool of createWebTools(options)) ctx.registerTool(tool)
      ctx.registerSection({ name: 'web', order: 100, text: WEB_PROMPT })
    },
  }
}
