import { setTimeout as sleep } from 'node:timers/promises'
import type { ToolExecutionError } from '../../core/tools/execution-error.ts'
import { publicUrl, readPublicPage } from '../http.ts'
import { robotsAllows } from '../content.ts'
import { createCrawlBrowser } from './browser.ts'
import { CrawlLog, createCrawlTask, loadCrawlTask, lockCrawlTask } from './store.ts'
import { canonicalOf, extractPaginationLinks, extractScopedLinks, inScope, normalizeLink } from './discover.ts'
import { extractPageContent, looksLikeDetail } from './extract.ts'
import { crawlDefaults, maxCrawlPages } from './types.ts'
import type {
  CrawlBudget, CrawlScopeSpec, CrawlTask, FailedPage, FetchedPage, PageRecord, SkippedPage,
} from './types.ts'

export interface CrawlRunnerOptions {
  directory: string
  scope: CrawlScopeSpec
  budget?: Partial<CrawlBudget>
  /** 页面读取注入点，测试时替换为假实现。 */
  readPage?: typeof readPublicPage
  allowFakeIp?: boolean
  /** 每次页面落盘后的回调，用于进度展示。 */
  onProgress?: (summary: CrawlSummaryView) => void
}

export interface CrawlSummaryView {
  discovered: number
  fetched: number
  skipped: number
  failed: number
}

interface QueueItem {
  url: string
  foundFrom?: string
}

type RobotsEntry = { status: number; text: string; contentType: string } | undefined

/** 内容身份键：与发现阶段的归一化规则一致，避免同页异形绕过去重。 */
function dedupeKey(value: string): string {
  try {
    return normalizeLink(value, new URL(value)) ?? value
  } catch {
    return value
  }
}

export class CrawlRunner {
  private readonly log: CrawlLog
  readonly id: string
  readonly budget: CrawlBudget
  readonly scope: CrawlScopeSpec
  private readonly readPage: typeof readPublicPage
  private readonly browser?: ReturnType<typeof createCrawlBrowser>
  private readonly onProgress?: (summary: CrawlSummaryView) => void
  private readonly knownUrls = new Map<string, 'pending' | PageRecord>()
  /** 已保存正文的身份索引：实际读取地址与声明的 canonical 都指向同一记录。 */
  private readonly owners = new Map<string, FetchedPage>()
  private readonly queue: QueueItem[] = []
  private readonly lastRequestAt = new Map<string, number>()
  private summary: CrawlSummaryView = { discovered: 0, fetched: 0, skipped: 0, failed: 0 }
  private ranOnce = false

  /** 创建新任务。 */
  static start(options: CrawlRunnerOptions): CrawlRunner {
    const budget: CrawlBudget = { ...crawlDefaults, ...options.budget }
    if (!Number.isSafeInteger(budget.maxPages) || budget.maxPages < 1 || budget.maxPages > maxCrawlPages ||
      !Number.isSafeInteger(budget.maxDurationMs) || budget.maxDurationMs < 1 || budget.maxDurationMs > 86_400_000 ||
      !Number.isSafeInteger(budget.requestDelayMs) || budget.requestDelayMs < 0) throw new Error('抓取预算无效')
    publicUrl(options.scope.entry, options.scope.browser ? false : options.allowFakeIp)
    const task = createCrawlTask(options.directory, {
      type: 'task/start', entry: options.scope.entry, scope: options.scope, budget,
    })
    return new CrawlRunner(task, options)
  }

  /** 恢复未结束的任务：已入库 URL 不重抓、不重复入库。 */
  static resume(options: Pick<CrawlRunnerOptions, 'directory' | 'readPage' | 'onProgress' | 'allowFakeIp'> & { id: string }): CrawlRunner {
    const task: CrawlTask = loadCrawlTask(options.directory, options.id)
    const last = task.events.at(-1)?.payload
    if (last?.type === 'task/end') throw new Error('该任务已结束，不能恢复')
    return new CrawlRunner(task, options)
  }

  private readonly task: CrawlTask
  private readonly allowFakeIp: boolean | undefined

  private constructor(task: CrawlTask, options: Pick<CrawlRunnerOptions, 'readPage' | 'onProgress' | 'allowFakeIp'>) {
    this.task = task
    this.log = new CrawlLog(task)
    this.id = task.id
    const start = task.events[0].payload
    if (start.type !== 'task/start') throw new Error('任务记录缺少起始事件')
    this.budget = start.budget
    this.scope = start.scope
    const readPage = options.readPage ?? readPublicPage
    this.allowFakeIp = this.scope.browser ? false : options.allowFakeIp
    this.readPage = (url, signal) => readPage(url, signal, this.allowFakeIp)
    if (this.scope.browser) this.browser = createCrawlBrowser()
    this.onProgress = options.onProgress
    // 恢复：重放已入库结果与发现记录。pending 的重新入队。
    for (const { payload } of task.events) {
      if (payload.type === 'page/result') {
        this.knownUrls.set(payload.url, payload.record)
        if (payload.record.status === 'fetched') {
          this.knownUrls.set(payload.record.url, payload.record)
          this.registerOwner(payload.record)
        }
        this.bump(payload.record.status)
      } else if (payload.type === 'page/discovered' && !this.knownUrls.has(payload.url)) {
        this.knownUrls.set(payload.url, 'pending')
        this.queue.push({ url: payload.url, ...(payload.foundFrom ? { foundFrom: payload.foundFrom } : {}) })
        this.summary.discovered++
      }
    }
  }

  get progress(): CrawlSummaryView {
    return { ...this.summary }
  }

  /**
   * 运行直到：队列清空(completed)、maxPages 触顶、时限用尽或外部 abort。
   * abort 时已保存结果立即可查；不写 task/end,下次可 resume。
   */
  async run(signal: AbortSignal, onProgress?: (summary: CrawlSummaryView) => void): Promise<'completed' | 'max_pages' | 'timeout'> {
    if (this.ranOnce) throw new Error('runner 只能运行一次；重新运行请 resume')
    this.ranOnce = true
    const report = (summary: CrawlSummaryView) => {
      this.onProgress?.(summary)
      onProgress?.(summary)
    }
    const unlock = lockCrawlTask(this.task.directory, this.id)
    const robots = this.robotsLoader()
    const deadline = AbortSignal.timeout(this.budget.maxDurationMs)
    const taskSignal = AbortSignal.any([signal, deadline])
    let reason: 'completed' | 'max_pages' | 'timeout' = 'completed'
    try {
      if (loadCrawlTask(this.task.directory, this.id).events.length !== this.task.events.length) {
        throw new Error('任务记录已更新，请重新恢复')
      }
      try {
        if (!this.queue.length && !this.hasSettled()) this.enqueue({ url: this.scope.entry })
        while (this.queue.length) {
          taskSignal.throwIfAborted()
          if (this.summary.fetched >= this.budget.maxPages) {
            reason = 'max_pages'
            break
          }
          const item = this.queue.shift()!
          if (this.knownUrls.get(item.url) !== 'pending') continue
          await this.processUrl(item, robots, taskSignal)
          report(this.progress)
        }
      } catch (error) {
        signal.throwIfAborted()
        if (!deadline.aborted) throw error
        reason = 'timeout'
      }
      this.log.append({ type: 'task/end', reason, summary: { ...this.summary } })
      return reason
    } finally {
      try {
        await this.browser?.close()
      } finally { unlock() }
    }
  }

  private hasSettled(): boolean {
    return this.summary.fetched + this.summary.skipped + this.summary.failed > 0
  }

  private robotsLoader(): (url: URL, signal: AbortSignal) => Promise<RobotsEntry> {
    const cache = new Map<string, RobotsEntry>()
    return async (url, signal) => {
      if (cache.has(url.origin)) return cache.get(url.origin)
      await this.throttle(url, signal)
      const entry: RobotsEntry = await this.readPage(new URL('/robots.txt', url).href, signal)
        .then(page => ({ status: page.status, text: page.text, contentType: page.contentType }))
        .catch(() => undefined)
      cache.set(url.origin, entry)
      return entry
    }
  }

  private enqueue(item: QueueItem): void {
    if (this.knownUrls.has(item.url)) return
    // 发现软上限:同 host 全站默认下,聚合站的评论分页会无限膨胀;预算内抓不完的长尾不再入队。
    if (this.summary.discovered >= this.budget.maxPages * 100) return
    this.knownUrls.set(item.url, 'pending')
    this.log.append({ type: 'page/discovered', url: item.url, ...(item.foundFrom ? { foundFrom: item.foundFrom } : {}) })
    this.summary.discovered++
    if (this.owners.has(dedupeKey(item.url))) {
      this.settle(item, this.skip(item, 'duplicate'))
      return
    }
    this.queue.push(item)
  }

  private async processUrl(
    item: QueueItem,
    robots: (url: URL, signal: AbortSignal) => Promise<RobotsEntry>,
    signal: AbortSignal,
  ): Promise<void> {
    const url = new URL(item.url)
    if (this.owners.has(dedupeKey(item.url))) {
      // 该地址的正文已由另一变体保存，不再发起页面请求。
      this.settle(item, this.skip(item, 'duplicate'))
      return
    }
    const rules = await robots(url, signal)
    signal.throwIfAborted()
    if (!rules) {
      this.settle(item, this.skip(item, 'site_rules_unavailable'))
      return
    }
    if (rules.status !== 404 && rules.status !== 410) {
      if (rules.status !== 200 || !/^text\/plain\b/i.test(rules.contentType)) {
        this.settle(item, this.skip(item, 'site_rules_unavailable'))
        return
      }
      if (!robotsAllows(rules.text, url)) {
        this.settle(item, this.skip(item, 'robots_disallow'))
        return
      }
    }
    await this.throttle(url, signal)

    let page: Awaited<ReturnType<typeof readPublicPage>>
    try {
      page = await this.readPage(url.href, signal)
    } catch (error) {
      signal.throwIfAborted()
      const code = (error as ToolExecutionError).code
      this.settle(item, this.fail(item, typeof code === 'string' ? code : 'read_failed',
        error instanceof Error ? error.message : String(error)))
      return
    }

    if (page.status >= 300 && page.status < 400) {
      // 跳转：本页记为 duplicate,目标（若在范围内）作为新 URL 入队。
      let target: URL
      try {
        target = publicUrl(page.url, this.allowFakeIp)
      } catch {
        this.settle(item, this.skip(item, 'address_blocked'))
        return
      }
      this.settle(item, this.skip(item, 'duplicate'))
      if (inScope(target.href, this.scope)) this.enqueue({ url: target.href, foundFrom: item.foundFrom })
      return
    }
    if (page.status < 200 || page.status >= 300) {
      this.settle(item, this.fail(item, `http_${page.status}`, `网页请求失败：HTTP ${page.status}`))
      return
    }
    if (!/^(text\/html|application\/xhtml\+xml|text\/plain)\b/i.test(page.contentType)) {
      this.settle(item, this.skip(item, 'unsupported_type'))
      return
    }

    let html = page.text
    let pageUrl = item.url
    // Static first: server-rendered HTML with real content (body text or scoped links) skips the
    // browser — classic sites like HN never reach networkidle. A script-driven page whose static
    // HTML is only a shell (empty container + button label) still needs the render, otherwise
    // dynamically listed details are missed. Text alone is not a signal: button labels and
    // navigation boilerplate are text too.
    const staticContent = extractPageContent(page.text, item.url)
    const staticLooksComplete = staticContent.text.replace(/\s+/g, '').length >= 300
      || extractScopedLinks(page.text, item.url, this.scope).length >= 3
    if (this.browser && !staticLooksComplete && !/^text\/plain\b/i.test(page.contentType)) {
      try {
        const rendered = await this.browser.render(page, async (target, renderSignal, document) => {
          if ((document && !inScope(target.href, this.scope)) ||
            (rules.status === 200 && !robotsAllows(rules.text, target))) throw new Error('页面资源超出允许范围')
          await this.throttle(target, renderSignal)
          return this.readPage(target.href, renderSignal)
        }, AbortSignal.any([signal, AbortSignal.timeout(25_000)]))
        for (const snapshot of rendered) {
          if (inScope(snapshot.url, this.scope)) this.discoverLinks(snapshot.html, snapshot.url)
        }
        const first = rendered[0]
        if (first && inScope(first.url, this.scope)) {
          html = first.html
          pageUrl = first.url
        }
      } catch (error) {
        signal.throwIfAborted()
        // 渲染失败不放弃本页:静态 HTML 仍按原样处理,记录里保留失败痕迹由内容空缺自然体现。
      }
    }
    let canonical: string | null
    try {
      canonical = canonicalOf(html, pageUrl)
    } catch {
      canonical = null
    }
    const pageKey = dedupeKey(pageUrl)
    if (canonical && (!inScope(canonical, this.scope) || dedupeKey(canonical) === pageKey)) {
      canonical = null
    }
    const identityUrl = canonical ?? pageUrl
    if (this.owners.has(dedupeKey(identityUrl))) {
      // 同一内容已有成功读取的变体：副本只记重复，引用保持在已读地址上。
      this.settle(item, this.skip(item, 'duplicate'))
      return
    }

    const content = extractPageContent(html, pageUrl)
    this.discoverLinks(html, pageUrl)
    if (!looksLikeDetail(content, identityUrl)) {
      const needsBrowser = !this.browser && !content.text.trim() && /<script\b/i.test(html)
      this.settle(item, this.skip(item, needsBrowser ? 'js_required' : 'navigation_page'))
      return
    }
    const record: FetchedPage = {
      url: pageUrl,
      ...(item.foundFrom ? { foundFrom: item.foundFrom } : {}),
      ...(canonical ? { canonicalUrl: canonical } : {}),
      status: 'fetched',
      content,
      fetchedAt: new Date().toISOString(),
    }
    this.settle(item, record)
    this.registerOwner(record)
    if (canonical && this.knownUrls.get(canonical) === 'pending') {
      // 原版尚未读取：正文已由当前变体保存，原版不再请求。
      this.settle({ url: canonical }, this.skip({ url: canonical }, 'duplicate'))
    }
  }

  private registerOwner(record: FetchedPage): void {
    const actual = dedupeKey(record.url)
    if (!this.owners.has(actual)) this.owners.set(actual, record)
    if (record.canonicalUrl) {
      const canonical = dedupeKey(record.canonicalUrl)
      if (!this.owners.has(canonical)) this.owners.set(canonical, record)
    }
  }

  private discoverLinks(html: string, pageUrl: string): void {
    for (const link of extractScopedLinks(html, pageUrl, this.scope)) {
      this.enqueue({ url: link.url, foundFrom: pageUrl })
    }
    for (const next of extractPaginationLinks(html, pageUrl)) {
      if (inScope(next.url, this.scope)) this.enqueue({ url: next.url, foundFrom: pageUrl })
    }
  }

  private settle(item: QueueItem, record: PageRecord): void {
    this.knownUrls.set(item.url, record)
    if (record.status === 'fetched') this.knownUrls.set(record.url, record)
    this.log.append({ type: 'page/result', url: item.url, record })
    this.bump(record.status)
  }

  private bump(status: string): void {
    if (status === 'fetched') this.summary.fetched++
    else if (status === 'skipped') this.summary.skipped++
    else if (status === 'failed') this.summary.failed++
  }

  private skip(item: QueueItem, reason: SkippedPage['reason']): SkippedPage {
    return {
      url: item.url,
      ...(item.foundFrom ? { foundFrom: item.foundFrom } : {}),
      status: 'skipped',
      reason,
    }
  }

  private fail(item: QueueItem, code: string, error: string): FailedPage {
    return {
      url: item.url,
      ...(item.foundFrom ? { foundFrom: item.foundFrom } : {}),
      status: 'failed',
      code,
      error,
    }
  }

  private async throttle(url: URL, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const last = this.lastRequestAt.get(url.host) ?? 0
    const now = Date.now()
    const wait = Math.max(last + this.budget.requestDelayMs - now, 0)
    this.lastRequestAt.set(url.host, now + wait)
    if (wait > 0) await sleep(wait, undefined, { signal })
  }
}
