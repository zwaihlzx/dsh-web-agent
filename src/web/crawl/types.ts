import type { URL } from 'node:url'

/** 抓取范围：任务允许访问的站点与栏目边界。 */
export interface CrawlScopeSpec {
  /** 入口地址（首页或栏目首页）,必须是公网 http/https URL。 */
  entry: string
  /** 允许抓取的栏目路径前缀；为空时默认同主机全站。 */
  includePrefixes: string[]
  /** 明确排除的路径前缀，优先级高于 include。 */
  excludePrefixes: string[]
  /** 通过隔离的 Chrome 渲染 JavaScript 并尝试动态翻页。 */
  browser?: boolean
}

/** 运行预算：任一触顶即停止，已抓内容不受影响。 */
export interface CrawlBudget {
  /** 详情页最多抓取数。 */
  maxPages: number
  /** 任务总时限（毫秒）。 */
  maxDurationMs: number
  /** 同一 host 相邻请求的最小间隔（毫秒）。 */
  requestDelayMs: number
}

export const crawlDefaults: CrawlBudget = {
  maxPages: 50,
  maxDurationMs: 10 * 60_000,
  requestDelayMs: 1_000,
}

/** 单任务页数硬上限，避免一次任务把站点拖成全量镜像。 */
export const maxCrawlPages = 1_000

/** 页面四态。 */
export type PageStatus = 'discovered' | 'fetched' | 'skipped' | 'failed'

/** 跳过原因（验收时“为什么漏”的答案来源）。 */
export type SkipReason =
  | 'robots_disallow'
  | 'site_rules_unavailable'
  | 'address_blocked'
  | 'out_of_scope'
  | 'unsupported_type'
  | 'duplicate'
  | 'js_required'
  | 'navigation_page'
  | 'budget_exceeded'

/** 结构化提取结果。 */
export interface PageContent {
  title: string
  text: string
  /** 提取来源页的最终 URL；详情判定用查询参数识别聚合页。 */
  sourceUrl?: string
  /** 页面声明的栏目（面包屑或路径推断）。 */
  section: string
  /** 页面日期（发布/更新）,无法识别时缺省。 */
  publishedAt?: string
  /** 表格：每行为单元格数组，保留原始结构。 */
  tables: string[][]
  /** 附件链接（绝对 URL）。 */
  attachments: string[]
}

export interface DiscoveredPage {
  url: string
  /** 发现该页面的列表页 URL;入口页没有来源。 */
  foundFrom?: string
}

export interface FetchedPage extends DiscoveredPage {
  status: 'fetched'
  content: PageContent
  /** 抓取完成时间(ISO)。 */
  fetchedAt: string
  /** 页面声明的规范地址；仅用于去重，引用仍使用实际读取的 url。 */
  canonicalUrl?: string
}

export interface SkippedPage extends DiscoveredPage {
  status: 'skipped'
  reason: SkipReason
}

export interface FailedPage extends DiscoveredPage {
  status: 'failed'
  /** 失败错误码，沿用 web_fetch 的体系（read_timeout/site_blocked 等）。 */
  code: string
  error: string
}

export type PageRecord = FetchedPage | SkippedPage | FailedPage

/**
 * 任务事件（JSONL 每行一个）:
 * - task/start    任务创建，含范围与预算
 * - page/discovered 发现新页面（仅记录，未抓取）
 * - page/result   页面终态(fetched/skipped/failed)
 * - task/end      任务停止（完成或预算触顶）
 */
export type CrawlEventPayload =
  | { type: 'task/start'; entry: string; scope: CrawlScopeSpec; budget: CrawlBudget }
  | { type: 'page/discovered'; url: string; foundFrom?: string }
  | { type: 'page/result'; url: string; record: PageRecord }
  | { type: 'task/end'; reason: 'completed' | 'max_pages' | 'timeout' | 'aborted'; summary: CrawlSummary }

export interface CrawlSummary {
  discovered: number
  fetched: number
  skipped: number
  failed: number
}

export interface CrawlEvent {
  seq: number
  time: string
  payload: CrawlEventPayload
}

export interface CrawlTask {
  id: string
  /** 任务根目录（创建时传入的 directory,锁与恢复都用它）。 */
  directory: string
  path: string
  events: CrawlEvent[]
}

/** 归一化后的链接信息，由 discover 模块产出。 */
export interface NormalizedLink {
  url: string
  /** 归一化前的原始 URL（仅用于发现记录）。 */
  raw: string
}

export type { URL }
