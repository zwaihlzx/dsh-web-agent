import assert from 'node:assert/strict'
import test from 'node:test'
import { partitionCrawlPages, unfinishedLabel } from '../src/ui/crawl-pages.js'

test('抓取页把成功项提前，跳过和失败保持原顺序', () => {
  const records = [
    { url: 'https://example.com/skip', status: 'skipped', reason: 'js_required' },
    { url: 'https://example.com/ok-1', status: 'fetched', content: { title: '第一篇' } },
    { url: 'https://example.com/fail', status: 'failed', code: 'read_timeout' },
    { url: 'https://example.com/ok-2', status: 'fetched', content: { title: '第二篇' } },
  ]
  const { fetched, unfinished } = partitionCrawlPages(records)
  assert.deepEqual(fetched.map(record => record.url), ['https://example.com/ok-1', 'https://example.com/ok-2'])
  assert.deepEqual(unfinished.map(record => record.url), ['https://example.com/skip', 'https://example.com/fail'])
  assert.equal(unfinishedLabel(unfinished[0]), '跳过')
  assert.equal(unfinishedLabel(unfinished[1]), '失败')
})

test('只有成功项时不生成未抓取区块，全部失败时成功列表为空', () => {
  const success = partitionCrawlPages([{ url: 'https://example.com/ok', status: 'fetched' }])
  assert.equal(success.fetched.length, 1)
  assert.equal(success.unfinished.length, 0)
  const failure = partitionCrawlPages([
    { url: 'https://example.com/skip', status: 'skipped' },
    { url: 'https://example.com/fail', status: 'failed' },
  ])
  assert.equal(failure.fetched.length, 0)
  assert.equal(failure.unfinished.length, 2)
})
