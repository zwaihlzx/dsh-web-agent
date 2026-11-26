import type { ToolExecutionError } from '../../core/tools/execution-error.ts'
import { publicUrl, readPublicPage } from '../http.ts'
import { robotsAllows } from '../content.ts'
import { CrawlLog, createCrawlTask, loadCrawlTask, lockCrawlTask } from './store.ts'
import { canonicalOf, extractPaginationLinks, extractScopedLinks } from './discover.ts'
import { extractPageContent, looksLikeDetail } from './extract.ts'
import { crawlDefaults } from './types.ts'
import type {
  CrawlBudget, CrawlScopeSpec, CrawlTask, FailedPage, PageRecord, SkippedPage,
} from './types.ts'

export interface CrawlRunnerOptions {
  directory: string
  scope: CrawlScopeSpec
  budget?: Partial<CrawlBudget>
  /** 页面读取注入点,测试时替换为假实现。 */
  readPage?: typeof readPublicPage
  /** 每次页面落盘后的回调,用于进度展示。 */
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

export class CrawlRunner {
  private readonly log: CrawlLog
  readonly id: string
  readonly budget: CrawlBudget
  readonly scope: CrawlScopeSpec
  private readonly readPage: typeof readPublicPage
  private readonly onProgress?: (summary: CrawlSummaryView) => void
  private readonly knownUrls = new Map<string, 'pending' | PageRecord>()
  private readonly queue: QueueItem[] = []
  private readonly lastRequestAt = new Map<string, number>()
  private summary: CrawlSummaryView = { discovered: 0, fetched: 0, skipped: 0, failed: 0 }
  private startedAt = 0
  private ranOnce = false

  /** 创建新任务。 */
  static start(options: CrawlRunnerOptions): CrawlRunner {
    const budget: CrawlBudget = { ...crawlDefaults, ...options.budget }
    publicUrl(options.scope.entry)
    const task = createCrawlTask(options.directory, {
      type: 'task/start', entry: options.scope.entry, scope: options.scope, budget,
    })
    return new CrawlRunner(task, options)
  }

  /** 恢复未结束的任务:已入库 URL 不重抓、不重复入库。 */
  static resume(options: { directory: string; id: string; readPage?: typeof readPublicPage; onProgress?: CrawlRunnerOptions['onProgress'] }): CrawlRunner {
    const task: CrawlTask = loadCrawlTask(options.directory, options.id)
    const last = task.events.at(-1)?.payload
    if (last?.type === 'task/end') throw new Error('该任务已结束，不能恢复')
    return new CrawlRunner(task, options)
  }

  private readonly task: CrawlTask

  private constructor(task: CrawlTask, options: Pick<CrawlRunnerOptions, 'readPage' | 'onProgress'>) {
    this.task = task
    this.log = new CrawlLog(task)
    this.id = task.id
    const start = task.events[0].payload
    if (start.type !== 'task/start') throw new Error('任务记录缺少起始事件')
    this.budget = start.budget
    this.scope = start.scope
    this.readPage = options.readPage ?? readPublicPage
    this.onProgress = options.onProgress
    // 恢复:重放已入库结果与发现记录。pending 的重新入队。
    for (const { payload } of task.events) {
      if (payload.type === 'page/result') {
        this.knownUrls.set(payload.url, payload.record)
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
   * 运行直到:队列清空(completed)、maxPages 触顶、时限用尽或外部 abort。
   * abort 时已保存结果立即可查;不写 task/end,下次可 resume。
   */
  async run(signal: AbortSignal): Promise<'completed' | 'max_pages' | 'timeout'> {
    if (this.ranOnce) throw new Error('runner 只能运行一次;重新运行请 resume')
    this.ranOnce = true
    const unlock = lockCrawlTask(this.task.directory, this.id)
    const robots = this.robotsLoader()
    this.startedAt = Date.now()
    let reason: 'completed' | 'max_pages' | 'timeout' = 'completed'
    try {
      if (!this.queue.length && !this.hasSettled()) this.enqueue({ url: this.scope.entry })
      while (this.queue.length) {
        signal.throwIfAborted()
        if (this.summary.fetched >= this.budget.maxPages) {
          reason = 'max_pages'
          break
        }
        if (Date.now() - this.startedAt > this.budget.maxDurationMs) {
          reason = 'timeout'
          break
        }
        const item = this.queue.shift()!
        // 恢复时发现记录可能先于结果记录;已有终态的 URL 跳过,避免重抓。
        if (this.knownUrls.get(item.url) !== 'pending') continue
        await this.processUrl(item, robots, signal)
        this.onProgress?.(this.progress)
      }
      this.log.append({ type: 'task/end', reason, summary: { ...this.summary } })
      return reason
    } catch (error) {
      // abort/异常:保留已保存内容,不写 task/end,允许 resume。
      if (!this.log.snapshot().at(-1) || this.log.snapshot().at(-1)?.payload.type !== 'task/end') {
        // 不追加任何事件;进度已逐条落盘。
      }
      throw error
    } finally {
      unlock()
    }
  }

  private hasSettled(): boolean {
    return this.summary.fetched + this.summary.skipped + this.summary.failed > 0
  }

  private robotsLoader(): (url: URL, signal: AbortSignal) => Promise<RobotsEntry> {
    const cache = new Map<string, RobotsEntry>()
    return async (url, signal) => {
      const cached = cache.get(url.origin)
      if (cached !== undefined) return cached
      const entry: RobotsEntry = await this.readPage(new URL('/robots.txt', url).href, signal)
        .then(page => ({ status: page.status, text: page.text, contentType: page.contentType }))
        .catch(() => undefined)
      cache.set(url.origin, entry)
      return entry
    }
  }

  private enqueue(item: QueueItem): void {
    if (this.knownUrls.has(item.url)) return
    this.knownUrls.set(item.url, 'pending')
    this.log.append({ type: 'page/discovered', url: item.url, ...(item.foundFrom ? { foundFrom: item.foundFrom } : {}) })
    this.summary.discovered++
    this.queue.push(item)
  }

  private async processUrl(
    item: QueueItem,
    robots: (url: URL, signal: AbortSignal) => Promise<RobotsEntry>,
    signal: AbortSignal,
  ): Promise<void> {
    const url = new URL(item.url)
    const rules = await robots(url, signal)
    if (rules && rules.status !== 404 && rules.status !== 410) {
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
      // 跳转:本页记为 duplicate,目标(若在范围内)作为新 URL 入队。
      let target: URL
      try {
        target = publicUrl(page.url)
      } catch {
        this.settle(item, this.skip(item, 'address_blocked'))
        return
      }
      this.settle(item, this.skip(item, 'duplicate'))
      if (inScopeOf(target.href, this.scope)) this.enqueue({ url: target.href, foundFrom: item.foundFrom })
      return
    }
    if (page.status < 200 || page.status >= 300) {
      this.settle(item, this.fail(item, `http_${page.status}`, `网页请求失败：HTTP ${page.status}`))
      return
    }
    if (!/^(text\/html|application\/xhtml\+xml|text\/plain)\b/i.test(page.contentType)) {
      this.settle(item, this.skip(item, 'out_of_scope'))
      return
    }

    const html = page.text
    let canonical: string | null
    try {
      canonical = canonicalOf(html, item.url)
    } catch {
      canonical = null
    }
    if (canonical && canonical !== item.url) {
      if (this.knownUrls.has(canonical)) {
        this.settle(item, this.skip(item, 'duplicate'))
        return
      }
      // canonical 变更:以规范地址为准重新结算。
      this.knownUrls.delete(item.url)
      item = { url: canonical, ...(item.foundFrom ? { foundFrom: item.foundFrom } : {}) }
    }

    const content = extractPageContent(html, item.url)
    this.discoverLinks(html, item.url)
    if (!looksLikeDetail(content)) {
      // 列表页:只贡献发现,自身不作为结果落库(记 duplicate 以免重复入队)。
      this.settle(item, this.skip(item, 'duplicate'))
      return
    }
    this.settle(item, {
      url: item.url,
      ...(item.foundFrom ? { foundFrom: item.foundFrom } : {}),
      status: 'fetched',
      content,
      fetchedAt: new Date().toISOString(),
    })
  }

  private discoverLinks(html: string, pageUrl: string): void {
    for (const link of extractScopedLinks(html, pageUrl, this.scope)) {
      this.enqueue({ url: link.url, foundFrom: pageUrl })
    }
    for (const next of extractPaginationLinks(html, pageUrl)) {
      this.enqueue({ url: next.url, foundFrom: pageUrl })
    }
  }

  private settle(item: QueueItem, record: PageRecord): void {
    this.knownUrls.set(item.url, record)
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
    const last = this.lastRequestAt.get(url.host) ?? 0
    const wait = Math.max(this.budget.requestDelayMs - (Date.now() - last), 0)
    if (wait > 0) await sleep(wait, signal)
    this.lastRequestAt.set(url.host, Date.now())
  }
}

function inScopeOf(url: string, scope: CrawlScopeSpec): boolean {
  try {
    const parsed = new URL(url)
    const entry = new URL(scope.entry)
    if (parsed.hostname !== entry.hostname) return false
    const includes = scope.includePrefixes.length ? scope.includePrefixes : [entry.pathname]
    if (scope.excludePrefixes.some(prefix => parsed.pathname.startsWith(prefix))) return false
    return includes.some(prefix => parsed.pathname.startsWith(prefix))
  } catch {
    return false
  }
}

function dirnameOf(path: string): string {
  const cut = path.lastIndexOf('/')
  return cut === 0 ? '/' : path.slice(0, cut + 1)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(), ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    }, { once: true })
  })
}
