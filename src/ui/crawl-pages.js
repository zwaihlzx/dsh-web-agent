export function partitionCrawlPages(records) {
  const fetched = []
  const unfinished = []
  for (const record of records ?? []) {
    if (record?.status === 'fetched') fetched.push(record)
    else unfinished.push(record)
  }
  return { fetched, unfinished }
}

export function unfinishedLabel(record) {
  return record?.status === 'skipped' ? '跳过' : '失败'
}
