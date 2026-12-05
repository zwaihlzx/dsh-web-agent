import { addAbortListener } from 'node:events'
import { createHash } from 'node:crypto'

export interface VisionObservation {
  text: string
  model?: string
  error?: string
}

export interface VisionClient {
  observe(image: Buffer, mediaType: string, question: string, signal: AbortSignal): Promise<VisionObservation>
}

export interface OpenAiVisionOptions {
  apiKey: string
  baseUrl: string
  model: string
  timeoutMs?: number
  maxTokens?: number
  fetchImpl?: typeof fetch
}

/** 竞速：不管底层 fetch 是否理会 signal，我方中止立即 reject；只允许一次 settle，避免已 settle 后的底层 rejection 变成未处理拒绝。 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let listener: ReturnType<typeof addAbortListener> | undefined
    const settle = (apply: (value: T | unknown) => void, value: T | unknown) => {
      if (settled) return
      settled = true
      listener?.[Symbol.dispose]()
      apply(value)
    }
    if (signal.aborted) {
      // fetch 已带 aborted signal 发出，其 rejection 不再有用，吞掉避免未处理拒绝。
      promise.catch(() => {})
      reject(signal.reason)
      return
    }
    listener = addAbortListener(signal, () => settle(reject, signal.reason))
    promise.then(
      value => settle(resolve, value),
      error => settle(reject, error),
    )
  })
}

/**
 * 研究流程专用的视觉调用：把图像字节以 OpenAI 兼容 vision 格式
 * （data URL）发往聊天网关，返回观察文本。网络、HTTP、畸形响应
 * 都归入 error 字段而不抛出；调用方主动取消时按原 reason 抛出。
 */
export function createOpenAiVision(options: OpenAiVisionOptions): VisionClient {
  const timeoutMs = options.timeoutMs ?? 30_000
  const maxTokens = options.maxTokens ?? 800
  const send = options.fetchImpl ?? fetch
  const baseUrl = options.baseUrl.replace(/\/$/, '')
  return {
    async observe(image, mediaType, question, signal) {
      const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      try {
        const response = await abortable(send(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: options.model,
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: question },
                { type: 'image_url', image_url: { url: `data:${mediaType};base64,${image.toString('base64')}` } },
              ],
            }],
            max_tokens: maxTokens,
          }),
          signal: combined,
        }), combined)
        if (!response.ok) {
          await response.body?.cancel()
          return { text: '', model: options.model, error: `视觉请求失败：HTTP ${response.status}` }
        }
        const data = await abortable(response.json(), combined) as { choices?: { message?: { content?: unknown } }[] }
        const content = data.choices?.[0]?.message?.content
        if (typeof content !== 'string') {
          return { text: '', model: options.model, error: '视觉响应缺少 choices[0].message.content' }
        }
        return { text: content, model: options.model }
      } catch (error) {
        if (signal.aborted) throw signal.reason
        const timedOut = combined.aborted && !signal.aborted
        const message = timedOut
          ? `视觉请求超时（${timeoutMs / 1000} 秒无响应），已停止`
          : `视觉调用失败：${error instanceof Error ? error.message : String(error)}`
        return { text: '', model: options.model, error: message }
      }
    },
  }
}

export interface MockVisionAnswer {
  url?: string
  sha256?: string
  observation: string
}

/** 确定性模拟视觉模型：按图像 sha256（其次 URL）返回预设观察；未收录返回无法辨认。 */
export function compileMockVision(answers: MockVisionAnswer[]): VisionClient {
  const byHash = new Map<string, string>()
  const byUrl = new Map<string, string>()
  for (const answer of answers) {
    if (answer.sha256) byHash.set(answer.sha256, answer.observation)
    if (answer.url) byUrl.set(answer.url, answer.observation)
  }
  return {
    async observe(image, _mediaType, _question, signal) {
      signal.throwIfAborted()
      const sha = createHash('sha256').update(image).digest('hex')
      const observation = byHash.get(sha)
      if (!observation) {
        return { text: '无法辨认：图像未收录。', model: 'mock-vision', error: '未收录' }
      }
      return { text: observation, model: 'mock-vision' }
    },
    byUrl,
  }
}