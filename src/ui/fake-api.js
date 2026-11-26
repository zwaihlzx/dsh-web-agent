const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const clone = value => structuredClone(value)

let sessionCounter = 0
const failedQuestions = new Set()

const sessions = [
  {
    id: 'demo-node-streams',
    title: 'Node.js 流式响应研究',
    createdAt: '2026-11-19T08:30:00.000Z',
    updatedAt: '2026-11-19T09:42:00.000Z',
    messages: [
      { id: 'm-node-1', role: 'user', content: 'Node.js 的流式响应适合处理什么场景？', createdAt: '2026-11-19T09:40:00.000Z' },
      {
        id: 'm-node-2',
        role: 'assistant',
        content: '流式响应适合逐步传输大文件、模型输出和持续事件。它可以降低等待时间，但仍需处理背压、连接中断和资源释放。\n\n这份回答来自固定假数据，右侧来源用于演示证据状态。',
        createdAt: '2026-11-19T09:42:00.000Z',
      },
    ],
    sources: [
      {
        id: 'source-node-doc',
        title: 'Node.js 官方文档：Stream',
        url: 'https://nodejs.org/api/stream.html',
        kind: 'html',
        status: 'read',
        excerpt: '已读取正文：流是处理逐块读写数据的抽象接口，示例包含 readable、writable 与 pipeline。',
      },
      {
        id: 'source-node-pdf',
        title: '流式处理研究笔记（PDF）',
        url: 'https://example.com/research/stream-notes.pdf',
        kind: 'pdf',
        status: 'read',
        page: 12,
        excerpt: '已读取 PDF 第 12 页：讨论分块传输时的缓冲区大小与背压。',
      },
      {
        id: 'source-node-search',
        title: 'Web Streams 搜索结果',
        url: 'https://developer.mozilla.org/en-US/docs/Web/API/Streams_API',
        kind: 'html',
        status: 'snippet',
        excerpt: '仅搜索摘要：Streams API 允许把网络数据拆成可按需处理的小块，尚未读取正文。',
      },
      {
        id: 'source-node-error',
        title: '旧版流式接口资料',
        url: 'https://example.com/legacy-streams',
        kind: 'html',
        status: 'error',
        excerpt: '目标页面返回 403，未获得可引用的正文。',
        error: '模拟读取失败：HTTP 403',
      },
    ],
    tools: [
      {
        id: 'tool-node-search',
        name: 'web_search',
        status: 'success',
        arguments: { query: 'Node.js stream backpressure' },
        result: '找到 3 条结果：官方 Stream 文档、Web Streams 条目、旧版接口资料。',
      },
      {
        id: 'tool-node-fetch',
        name: 'web_fetch',
        status: 'success',
        arguments: { url: 'https://nodejs.org/api/stream.html' },
        result: '已提取静态正文，保留 Stream 与背压相关段落。',
      },
      {
        id: 'tool-node-error',
        name: 'web_fetch',
        status: 'error',
        arguments: { url: 'https://example.com/legacy-streams' },
        error: '模拟读取失败：HTTP 403',
      },
    ],
  },
  {
    id: 'demo-robots',
    title: 'robots.txt 与网页抓取',
    createdAt: '2026-11-18T10:00:00.000Z',
    updatedAt: '2026-11-18T11:18:00.000Z',
    messages: [
      { id: 'm-robots-1', role: 'user', content: '抓取页面前为什么要检查 robots.txt？', createdAt: '2026-11-18T11:16:00.000Z' },
      {
        id: 'm-robots-2',
        role: 'assistant',
        content: 'robots.txt 用来表达站点对自动抓取的访问规则。抓取前应识别适用的用户代理组，并检查目标路径是否允许访问。\n\n当前展示的是历史假消息，不代表重新执行过搜索。',
        createdAt: '2026-11-18T11:18:00.000Z',
      },
    ],
    sources: [
      {
        id: 'source-robots-doc',
        title: 'robots.txt 简介',
        url: 'https://developers.google.com/search/docs/crawling-indexing/robots/intro',
        kind: 'html',
        status: 'read',
        excerpt: '已读取正文：robots.txt 规定抓取器可以访问站点中的哪些路径。',
      },
      {
        id: 'source-robots-pdf',
        title: '课堂讲义：礼貌抓取（PDF）',
        url: 'https://example.com/slides/polite-crawler.pdf',
        kind: 'pdf',
        status: 'read',
        page: 4,
        excerpt: '已读取 PDF 第 4 页：包含请求频率、超时和失败处理建议。',
      },
      {
        id: 'source-robots-search',
        title: 'RFC 9309 搜索结果',
        url: 'https://www.rfc-editor.org/rfc/rfc9309.html',
        kind: 'html',
        status: 'snippet',
        excerpt: '仅搜索摘要：Robots Exclusion Protocol 的标准化说明，未读取正文。',
      },
    ],
    tools: [
      {
        id: 'tool-robots-search',
        name: 'web_search',
        status: 'success',
        arguments: { query: 'robots.txt RFC 9309' },
        result: '返回 robots.txt 简介、RFC 9309 和课堂讲义三条固定结果。',
      },
      {
        id: 'tool-robots-fetch',
        name: 'web_fetch',
        status: 'error',
        arguments: { url: 'https://example.com/private' },
        error: '模拟失败：robots.txt 禁止抓取该路径。',
      },
    ],
  },
]

function findSession(id) {
  const session = sessions.find(item => item.id === id)
  if (!session) throw new Error('找不到这个演示会话。')
  return session
}

function messageId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

export async function listSessions() {
  await delay(180)
  return clone(sessions
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(({ id, title, updatedAt, messages }) => ({
      id,
      title,
      updatedAt,
      preview: messages.at(-1)?.content ?? '暂无消息，开始一个新的研究问题。',
    })))
}

export async function getSession(id) {
  await delay(220)
  return clone(findSession(id))
}

export async function createSession() {
  await delay(240)
  sessionCounter++
  const now = new Date().toISOString()
  const session = {
    id: `demo-new-${sessionCounter}`,
    title: '新研究',
    createdAt: now,
    updatedAt: now,
    messages: [],
    sources: [],
    tools: [],
  }
  sessions.push(session)
  return clone(session)
}

export async function sendMessage(sessionId, question) {
  await delay(850)
  const session = findSession(sessionId)
  const text = question.trim()
  if (!text) throw new Error('请输入一个问题。')
  if (text.length > 2000) throw new Error('问题不能超过 2000 个字符。')

  const failureKey = `${sessionId}\n${text}`
  if (/失败|错误/.test(text) && !failedQuestions.has(failureKey)) {
    failedQuestions.add(failureKey)
    throw new Error('模拟网络错误：消息未发送成功。点击“重试”会再次调用同一个假接口。')
  }

  const now = new Date().toISOString()
  session.messages.push(
    { id: messageId('user'), role: 'user', content: text, createdAt: now },
    {
      id: messageId('assistant'),
      role: 'assistant',
      content: `这是针对“${text}”的固定演示回复。\n\n真实接口接入后，这里应返回模型回答。当前没有发起搜索、读取网页或调用任何付费 API。`,
      createdAt: new Date().toISOString(),
    },
  )
  const sourceBase = messageId('source')
  session.sources.push(
    {
      id: `${sourceBase}-read`,
      title: `与“${text.slice(0, 24)}”相关的演示正文`,
      url: 'https://example.com/research/full-text',
      kind: 'html',
      status: 'read',
      excerpt: '已读取正文：这是新消息产生的固定证据卡片，不是真实网页内容。',
    },
    {
      id: `${sourceBase}-pdf`,
      title: '演示研究附件（PDF）',
      url: 'https://example.com/research/evidence.pdf',
      kind: 'pdf',
      status: 'read',
      page: 3,
      excerpt: '已读取 PDF 第 3 页：用于演示页码与安全原文链接。',
    },
    {
      id: `${sourceBase}-snippet`,
      title: '仅含摘要的演示结果',
      url: 'https://example.com/search/snippet-only',
      kind: 'html',
      status: 'snippet',
      excerpt: '仅搜索摘要：尚未读取正文，不能把摘要当成完整证据。',
    },
  )
  session.tools.push(
    {
      id: messageId('tool-search'),
      name: 'web_search',
      status: 'success',
      arguments: { query: text },
      result: '固定工具结果：返回 3 条演示来源，没有真实联网。',
    },
    {
      id: messageId('tool-fetch'),
      name: 'web_fetch',
      status: 'success',
      arguments: { url: 'https://example.com/research/full-text' },
      result: '固定工具结果：提取演示正文。',
    },
  )
  if (session.title === '新研究') session.title = text.slice(0, 22)
  session.updatedAt = new Date().toISOString()
  return clone(session)
}
