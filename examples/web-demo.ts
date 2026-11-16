import { Agent } from '../src/core/index.ts'
import type { Llm } from '../src/core/index.ts'
import { createWebTools } from '../src/web/tools.ts'
import { WEB_PROMPT } from '../src/web/prompt.ts'

// Explicit fixtures exercise the same tools without network requests or paid API calls.
const tools = createWebTools({
  apiKey: 'demo-placeholder',
  searchFetch: async () => Response.json({ results: [{ title: '演示文档', url: 'https://example.com/docs', content: '测试资料：Agent 通过工具读取网页。' }] }),
  readPage: async url => url.endsWith('/robots.txt')
    ? { url, status: 404, contentType: 'text/plain', text: '' }
    : { url, status: 200, contentType: 'text/html; charset=utf-8', text: '<title>演示文档</title><main><h1>Agent</h1><p>Agent 根据任务调用工具，并把结果交给模型继续处理。</p></main>' },
})
const llm: Llm = {
  async complete({ messages }) {
    const results = messages.filter(message => message.role === 'tool')
    if (!results.length) return { toolCalls: [{ id: 's1', name: 'web_search', arguments: { query: 'Agent 工具调用' } }] }
    if (results.length === 1) {
      const result = JSON.parse(results[0].content).results[0]
      return { toolCalls: [{ id: 'f1', name: 'web_fetch', arguments: { url: result.url } }] }
    }
    const page = JSON.parse(results[1].content)
    return { content: `${page.text}\n来源：${page.url}` }
  },
}
const agent = new Agent({ llm, tools, systemPrompt: WEB_PROMPT })
console.log('离线演示：模型与网页数据均为固定样例，不代表真实联网效果。')
console.log(await agent.run('Agent 如何使用工具？'))
console.log('工具顺序：', agent.session.snapshot()
  .filter(event => event.payload.type === 'tool/start')
  .map(event => event.payload.type === 'tool/start' ? event.payload.call.name : '')
  .join(' → '))
