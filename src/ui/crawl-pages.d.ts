export interface CrawlPageRecord {
  url: string
  status: string
  reason?: string
  code?: string
  content?: Record<string, unknown>
}

export function partitionCrawlPages(records: readonly CrawlPageRecord[] | null | undefined): {
  fetched: CrawlPageRecord[]
  unfinished: CrawlPageRecord[]
}

export function unfinishedLabel(record: CrawlPageRecord | null | undefined): string
