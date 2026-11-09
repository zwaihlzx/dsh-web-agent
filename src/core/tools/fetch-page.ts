import type { AgentTool } from '../types.ts'

export const fetchPageTool: AgentTool = {
  name: 'fetch_page',
  description: '获取一个 http/https 网页，返回状态码、内容类型和页面文本。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '要抓取的完整 URL' },
      timeoutMs: { type: 'number', description: '可选超时时间，默认 15000ms' },
    },
    required: ['url'],
    additionalProperties: false,
  },
  async execute(args, context) {
    const url = requireUrl(args.url)
    const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 15_000
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)])
    const response = await fetch(url, {
      headers: { 'User-Agent': 'dsh-minimal-crawler/1.0' },
      redirect: 'follow',
      signal,
    })
    if (!response.ok) throw new Error(`网页请求失败：HTTP ${response.status} ${url}`)

    const maxBytes = 1_000_000
    const declaredSize = Number(response.headers.get('content-length') ?? 0)
    if (declaredSize > maxBytes) throw new Error(`网页超过大小限制：${declaredSize} bytes`)

    const bytes = new Uint8Array(await response.arrayBuffer())
    const text = new TextDecoder().decode(bytes.slice(0, maxBytes))
    return JSON.stringify({
      url: response.url,
      status: response.status,
      contentType: response.headers.get('content-type') ?? '',
      text,
      truncated: bytes.length > maxBytes,
    })
  },
}

function requireUrl(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('url 必须是非空字符串')
  const url = new URL(value)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('只允许 http/https URL')
  }
  return url.href
}
