import type { AgentPlugin } from '../core/index.ts'
import { WEB_PROMPT } from './prompt.ts'
import { createWebTools } from './tools.ts'

export type WebPluginOptions = Parameters<typeof createWebTools>[0]

function currentDate(): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long',
  }).format(new Date())
}

export function webPlugin(options: WebPluginOptions): AgentPlugin {
  return {
    name: 'web',
    apply(ctx) {
      for (const tool of createWebTools(options)) ctx.registerTool(tool)
      ctx.registerSection({ name: 'now', order: 0, text: `当前日期（北京时间）：${currentDate()}。遇到“最近/最新/今天/本周/今年”等时间词时，以这个日期为“现在”来判断，并把相应年份带进搜索词或使用 web_search 的 timeRange。` })
      ctx.registerSection({ name: 'web', order: 100, text: WEB_PROMPT })
    },
  }
}
