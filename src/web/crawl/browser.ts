import { addAbortListener } from 'node:events'
import type { Browser } from 'playwright-core'
import { ToolExecutionError } from '../../core/tools/execution-error.ts'
import { publicUrl, type PageResponse } from '../http.ts'

export interface RenderedPage {
  url: string
  html: string
}

type ReadResource = (url: URL, signal: AbortSignal, document: boolean) => Promise<PageResponse>
const paginationName = /^(?:加载更多(?:内容)?|查看更多|下一页|load more|show more|next(?: page)?|›|»)(?:\s*[›»→])?$/i

export function createCrawlBrowser() {
  let browser: Browser | undefined

  return {
    async render(initial: PageResponse, readResource: ReadResource, signal: AbortSignal): Promise<RenderedPage[]> {
      signal.throwIfAborted()
      if (!browser) {
        try {
          const { chromium } = await import('playwright-core')
          browser = await chromium.launch({
            channel: 'chrome', chromiumSandbox: true, timeout: 8000,
            // Only fulfilled routes have network access. Disable automatic loopback bypass and non-proxied transports.
            proxy: { server: 'http://127.0.0.1:1', bypass: '<-loopback>' },
            args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--host-resolver-rules=MAP * ~NOTFOUND'],
          })
        } catch {
          signal.throwIfAborted()
          throw new ToolExecutionError('browser_unavailable', '动态抓取需要安装 Google Chrome 和 playwright-core')
        }
      }
      signal.throwIfAborted()
      const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false })
      const stop = addAbortListener(signal, () => { void context.close().catch(() => {}) })
      const origin = new URL(initial.url).origin
      let resources = 0
      try {
        await context.routeWebSocket('**/*', ws => ws.close())
        await context.route('**/*', async (route) => {
          try {
            const request = route.request()
            const url = publicUrl(request.url(), false)
            if (url.origin !== origin || request.method() !== 'GET' || signal.aborted
              || !['document', 'script', 'stylesheet', 'xhr', 'fetch'].includes(request.resourceType()) || ++resources > 32) {
              await route.abort()
              return
            }
            const document = request.resourceType() === 'document'
            const response = url.href === initial.url && document ? initial : await readResource(url, signal, document)
            if (response.url !== url.href || response.status < 200 || response.status >= 300 || response.pdf) {
              await route.abort()
              return
            }
            await route.fulfill({
              status: response.status, body: response.text,
              contentType: response.contentType.split(';', 1)[0] + '; charset=utf-8',
            })
          } catch {
            await route.abort().catch(() => {})
          }
        })
        const page = await context.newPage()
        await page.goto(initial.url, { waitUntil: 'domcontentloaded', timeout: 14_000 })
        await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {})
        signal.throwIfAborted()
        const snapshot = async () => ({ url: publicUrl(page.url(), false).href, html: (await page.content()).slice(0, 1_000_000) })
        const pages = [await snapshot()]
        // shortcut: six explicit pagination clicks per document; add a task budget if longer infinite lists are needed.
        for (let index = 0; index < 6; index++) {
          signal.throwIfAborted()
          const button = page.getByRole('button', { name: paginationName }).first()
          if (!await button.isVisible() || !await button.isEnabled() || await button.evaluate(node => node.closest('form') !== null)) break
          try {
            const previous = await page.evaluate(linkSignature)
            const url = page.url()
            await button.click({ timeout: 2000 })
            await page.waitForFunction(({ signature, url }) => location.href !== url ||
              Array.from(document.querySelectorAll('a[href]'), link => link.getAttribute('href')).join('\n') !== signature,
            { signature: previous, url }, { timeout: 2500 })
            const next = await snapshot()
            if (new URL(next.url).origin !== origin || pages.some(page => page.url === next.url && page.html === next.html)) break
            pages.push(next)
          } catch {
            signal.throwIfAborted()
            break
          }
        }
        return pages
      } finally {
        stop[Symbol.dispose]()
        await context.close().catch(() => {})
      }
    },
    async close() { await browser?.close() },
  }
}

function linkSignature(): string {
  return Array.from(document.querySelectorAll('a[href]'), link => link.getAttribute('href')).join('\n')
}
