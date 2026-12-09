// 仅课堂演示保留：允许访问本机（含 127.0.0.1），严禁注册进生产插件或用于公网抓取。
// 生产抓取请使用 src/web/plugin.ts 的 web_fetch（含公网地址校验、robots 与大小限制）。
import type { AgentTool } from '../src/core/types.ts'

const maxBytes = 1_000_000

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

    // 有效的 Content-Length 已超限时，请求体一步也不读，直接拒绝。
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared >= 0 && declared > maxBytes) {
      throw new Error(`网页超过大小限制：${declared} bytes`)
    }

    // 没有可信长度（chunked 或无该头）时按实际字节流式读取，超限即取消并保留已读内容。
    const reader = response.body?.getReader()
    if (!reader) {
      return JSON.stringify({
        url: response.url,
        status: response.status,
        contentType: response.headers.get('content-type') ?? '',
        text: '',
        truncated: false,
      })
    }
    const chunks: Uint8Array[] = []
    let size = 0
    let truncated = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > maxBytes) {
          truncated = true
          chunks.push(value.slice(0, value.length - (size - maxBytes)))
          await reader.cancel()
          break
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const text = new TextDecoder().decode(Buffer.concat(chunks))
    return JSON.stringify({
      url: response.url,
      status: response.status,
      contentType: response.headers.get('content-type') ?? '',
      text,
      truncated,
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
