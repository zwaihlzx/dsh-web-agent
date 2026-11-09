import type { AgentTool } from '../types.ts'

export const extractLinksTool: AgentTool = {
  name: 'extract_links',
  description: '从 HTML 中提取绝对链接，自动去重并过滤非 http/https 链接。',
  parameters: {
    type: 'object',
    properties: {
      html: { type: 'string', description: '网页 HTML 文本' },
      baseUrl: { type: 'string', description: '用于解析相对链接的页面 URL' },
      limit: { type: 'number', description: '最多返回多少条，默认 100' },
    },
    required: ['html', 'baseUrl'],
    additionalProperties: false,
  },
  async execute(args) {
    if (typeof args.html !== 'string') throw new Error('html 必须是字符串')
    if (typeof args.baseUrl !== 'string') throw new Error('baseUrl 必须是字符串')
    const base = new URL(args.baseUrl)
    const limit = typeof args.limit === 'number' ? Math.max(1, Math.floor(args.limit)) : 100
    const links = new Set<string>()
    // shortcut: regex extraction is enough for this teaching core; use an HTML parser for production pages.
    for (const match of args.html.matchAll(/\bhref\s*=\s*["']([^"']+)["']/gi)) {
      try {
        const url = new URL(match[1], base)
        if (url.protocol === 'http:' || url.protocol === 'https:') {
          url.hash = ''
          links.add(url.href)
        }
      } catch {
        // Ignore malformed href values and continue with the rest of the page.
      }
      if (links.size >= limit) break
    }
    return JSON.stringify([...links])
  },
}
