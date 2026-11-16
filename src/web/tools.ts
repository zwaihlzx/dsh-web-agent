import type { AgentTool } from '../core/types.ts'
import { extractPage, pageJson, robotsAllows } from './content.ts'
import { publicUrl, readJsonResponse, readPublicPage } from './http.ts'

export function createWebTools(options: {
  apiKey: string
  searchFetch?: typeof fetch
  readPage?: typeof readPublicPage
}): AgentTool[] {
  const searchFetch = options.searchFetch ?? fetch
  const readPage = options.readPage ?? readPublicPage
  let searches = 0
  let pages = 0
  return [{
    name: 'web_search',
    description: '搜索公开网页，返回最多三条标题、链接和摘要。摘要不代表已读取正文。每个任务最多搜索两次。',
    parameters: { type: 'object', properties: { query: { type: 'string', description: '具体的搜索关键词' } }, required: ['query'], additionalProperties: false },
    async execute(args, context) {
      if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 500) {
        throw new Error('query 必须是 1–500 字符的非空字符串')
      }
      if (!options.apiKey.trim()) throw new Error('缺少 TAVILY_API_KEY')
      context.signal.throwIfAborted()
      if (searches >= 2) throw new Error('搜索次数已达上限 2')
      searches++
      const response = await searchFetch('https://api.tavily.com/search', {
        method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: args.query.trim(),
          search_depth: 'basic',
          max_results: 3,
          include_answer: false,
          include_raw_content: false,
          auto_parameters: false,
        }),
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(15_000)]),
      })
      const data = await readJsonResponse(response) as { results?: unknown }
      if (!data || !Array.isArray(data.results)) throw new Error('搜索响应缺少 results 数组')
      const results: { title: string; url: string; snippet: string }[] = []
      for (const item of data.results.slice(0, 3)) {
        if (!item || typeof item !== 'object') continue
        const row = item as Record<string, unknown>
        try {
          const url = publicUrl(row.url).href
          results.push({ title: String(row.title ?? '').slice(0, 200), url, snippet: String(row.content ?? '').slice(0, 900) })
        } catch { /* Ignore invalid search URLs; DNS is checked again before fetching. */ }
      }
      return JSON.stringify({ query: args.query.trim(), results })
    },
  }, {
    name: 'web_fetch',
    description: '读取一个公开网页的静态正文，返回来源 URL、标题、正文和截断标记。最多读取三页；不执行网页脚本。',
    parameters: { type: 'object', properties: { url: { type: 'string', description: '完整 http/https 公网网页地址' } }, required: ['url'], additionalProperties: false },
    async execute(args, context) {
      const url = publicUrl(args.url)
      context.signal.throwIfAborted()
      if (pages >= 3) throw new Error('网页读取次数已达上限 3')
      pages++
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(15_000)])
      const robots = await readPage(new URL('/robots.txt', url).href, signal)
      if (robots.status !== 404 && robots.status !== 410) {
        if (robots.status !== 200 || !/^text\/plain\b/i.test(robots.contentType)) {
          throw new Error('无法确认 robots.txt 访问规则，停止抓取')
        }
        if (!robotsAllows(robots.text, url)) throw new Error('robots.txt 禁止抓取该路径')
      }
      const page = await readPage(url.href, signal)
      // A redirect may have different robots rules. Reject it rather than fetching unchecked target pages.
      if (page.url !== url.href) throw new Error(`网页发生跳转，请使用最终地址重新请求：${page.url}`)
      if (page.status < 200 || page.status >= 300) throw new Error(`网页请求失败：HTTP ${page.status}`)
      if (!/^(text\/html|application\/xhtml\+xml|text\/plain)\b/i.test(page.contentType)) {
        throw new Error('只支持 HTML 或纯文本网页')
      }
      const content = /^text\/plain\b/i.test(page.contentType) ? { title: '', text: page.text.trim() } : extractPage(page.text)
      if (!content.text) throw new Error('网页没有可读取的静态正文')
      return pageJson({ url: page.url, ...content })
    },
  }]
}
