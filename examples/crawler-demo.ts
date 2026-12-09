import { createServer } from 'node:http'
import { Agent, Session } from '../src/core/index.ts'
import type { Llm, Message, ModelReply } from '../src/core/index.ts'
import { extractLinksTool } from '../src/core/tools/index.ts'
import { fetchPageTool } from './fetch-page.ts'

const html = `<!doctype html>
<html lang="zh-CN">
  <head><title>dsh 爬虫演示页</title></head>
  <body>
    <h1>实验三：最小爬虫 Agent</h1>
    <a href="/news">课程新闻</a>
    <a href="/news#latest">课程新闻（重复）</a>
    <a href="https://example.com/">外部示例</a>
    <a href="mailto:crawler@example.com">联系邮箱</a>
  </body>
</html>`

const server = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  response.end(html)
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
if (!address || typeof address !== 'object') throw new Error('本地演示服务器启动失败')
const pageUrl = `http://127.0.0.1:${address.port}/`

class DemoLlm implements Llm {
  async complete(input: { messages: Message[] }): Promise<ModelReply> {
    const toolMessages = input.messages.filter(message => message.role === 'tool')
    if (toolMessages.length === 0) {
      return {
        content: '先获取演示页面。',
        toolCalls: [{ id: 'fetch-1', name: 'fetch_page', arguments: { url: pageUrl } }],
      }
    }

    if (toolMessages.length === 1) {
      const page = JSON.parse(toolMessages[0].content) as { url: string; text: string }
      return {
        content: '页面获取成功，继续提取链接。',
        toolCalls: [{
          id: 'links-1',
          name: 'extract_links',
          arguments: { html: page.text, baseUrl: page.url },
        }],
      }
    }

    const links = JSON.parse(toolMessages.at(-1)!.content) as string[]
    return { content: `抓取完成，去重后得到 ${links.length} 个链接：\n${links.join('\n')}` }
  }
}

try {
  const session = new Session('crawler-demo')
  const agent = new Agent({
    llm: new DemoLlm(),
    tools: [fetchPageTool, extractLinksTool],
    session,
    systemPrompt: '你是网页爬虫 agent。需要页面时调用工具，不要编造结果。',
  })

  console.log('=== dsh 最小 core：爬虫 Agent 演示 ===')
  const output = await agent.run('抓取演示页并提取其中的有效链接')
  console.log(`\n${output}`)
  console.log('\n--- 会话事件时间线 ---')
  for (const event of session.snapshot()) {
    const detail = event.payload.type === 'tool/start' ? ` -> ${event.payload.call.name}` : ''
    console.log(`${String(event.seq).padStart(2, '0')}  ${event.payload.type}${detail}`)
  }
  console.log(`\n事件总数：${session.snapshot().length}`)
} finally {
  await new Promise<void>(resolve => server.close(() => resolve()))
}
