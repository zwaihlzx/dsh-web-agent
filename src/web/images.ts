import { publicUrl, readPublicImage, readPublicPage, type PageResponse } from './http.ts'
import { robotsAllows } from './content.ts'
import { ToolExecutionError } from '../core/tools/execution-error.ts'

export interface PageImage {
  url: string
  alt: string
  context: string
}

const maxPageImages = 12
const maxAltLength = 200

/** 从静态 HTML 提取候选图片：img[src]、常见懒加载属性与 picture/source 的 srcset 首位。默认同源，跨域须显式白名单。 */
export function extractPageImages(html: string, pageUrl: string, allowCrossOriginHosts: string[]): PageImage[] {
  let base: URL
  try {
    base = publicUrl(pageUrl)
  } catch {
    return []
  }
  const allowing = (url: URL) =>
    url.origin === base.origin || allowCrossOriginHosts.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))
  const images: PageImage[] = []
  const seen = new Set<string>()
  const push = (raw: string, alt: string) => {
    if (images.length >= maxPageImages) return
    if (raw.trim().startsWith('data:')) return
    let candidate = ''
    for (const value of raw.split(',')) {
      const trimmed = value.trim()
      if (trimmed) {
        candidate = trimmed.split(/\s+/, 1)[0]
        break
      }
    }
    if (!candidate) return
    let url: URL
    try {
      url = publicUrl(new URL(candidate, base).href)
    } catch {
      return
    }
    if (!allowing(url) || seen.has(url.href)) return
    seen.add(url.href)
    images.push({ url: url.href, alt: alt.slice(0, maxAltLength), context: alt.slice(0, maxAltLength) })
  }
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
  const attribute = (tag: string, name: string) => {
    const match = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s\'"=<>`]+))', 'i').exec(tag)
    return cleanAttr(match?.[1] ?? match?.[2] ?? match?.[3] ?? '')
  }
  // img[src]/懒加载优先，picture/source 与 srcset 作为补充候选。
  for (const match of markup.matchAll(/<img(?=\s)[^>]*>/gi)) {
    const tag = match[0]
    const src = attribute(tag, 'src') || attribute(tag, 'data-src') || attribute(tag, 'data-original') || attribute(tag, 'data-lazy-src') || attribute(tag, 'data-lazyload')
    if (!src) continue
    push(src, attribute(tag, 'alt') || attribute(tag, 'title'))
  }
  for (const match of markup.matchAll(/<(?:source|img)(?=\s)[^>]*srcset[^>]*>/gi)) {
    push(attribute(match[0], 'srcset'), '')
  }
  return images
}

function cleanAttr(value: string): string {
  return value.replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").trim()
}

export interface ImageBytes {
  bytes: Buffer
  mediaType: string
  finalUrl: string
}

export interface ImageSource {
  fetch(url: string, signal: AbortSignal): Promise<ImageBytes>
}

export interface ImageSourceOptions {
  readImage?: (url: string, signal: AbortSignal, beforeRequest: (target: URL) => Promise<void>) => Promise<ImageBytes>
  allowHosts?: readonly string[]
  readPage?: typeof readPublicPage
  robotsTtlMs?: number
  timeoutMs?: number
}

/**
 * 受控图片下载：robots 检查（按 origin 缓存）→ 下载（限大小与超时）。
 * 域名策略（同源 / CDN 白名单）在候选发现层 extractPageImages 与调用方按页面 URL 执行。
 */
export function createImageSource(options: ImageSourceOptions): ImageSource {
  const readImage = options.readImage ?? (async (url, signal, beforeRequest) => {
    const response = await readPublicImage(url, signal, beforeRequest)
    return { bytes: response.bytes, mediaType: response.contentType, finalUrl: response.url }
  })
  const readPage = options.readPage ?? readPublicPage
  const robotsTtlMs = options.robotsTtlMs ?? 5 * 60_000
  const timeoutMs = options.timeoutMs ?? 10_000
  const robotsCache = new Map<string, { at: number; page: PageResponse }>()

  async function checkRobots(target: URL, signal: AbortSignal) {
    const cached = robotsCache.get(target.origin)
    let page = cached && Date.now() - cached.at <= robotsTtlMs ? cached.page : undefined
    if (!page) {
      let robotsUrl = new URL('/robots.txt', target)
      for (let hop = 0; ; hop++) {
        page = await readPage(robotsUrl.href, signal)
        if (page.status < 300 || page.status >= 400 || page.url === robotsUrl.href || hop >= 3) break
        robotsUrl = publicUrl(page.url)
      }
      if (page.status !== 200 && (page.status < 400 || page.status >= 500)) {
        throw new ToolExecutionError('image_blocked', 'robots.txt 无法确认访问规则，停止下载图片：' + target.href)
      }
      robotsCache.set(target.origin, { at: Date.now(), page })
    }
    if (page.status === 200 && !robotsAllows(page.text, target)) {
      throw new ToolExecutionError('image_blocked', 'robots.txt 禁止抓取该图片：' + target.href)
    }
  }

  return {
    async fetch(value, signal) {
      const target = publicUrl(value)
      const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      try {
        await checkRobots(target, combined)
        return await readImage(target.href, combined, async (next) => {
          if (next.origin !== target.origin && !options.allowHosts?.some(host => next.hostname === host || next.hostname.endsWith('.' + host))) {
            throw new ToolExecutionError('image_blocked', '图片跳转到未授权的域名：' + next.hostname)
          }
          await checkRobots(next, combined)
        })
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof ToolExecutionError) throw error
        throw new ToolExecutionError('image_fetch_failed', combined.aborted
          ? '图片下载超过 ' + timeoutMs / 1000 + ' 秒，已停止：' + target.href
          : '图片下载失败：' + (error instanceof Error ? error.message : String(error)))
      }
    },
  }
}
