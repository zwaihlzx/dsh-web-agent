import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { CrawlLog, createCrawlTask, deleteCrawlTask, loadCrawlTask, lockCrawlTask } from '../src/web/crawl/store.ts'
import type { CrawlEvent, FetchedPage, SkippedPage } from '../src/web/crawl/types.ts'

const scope = { entry: 'https://example.com/news/', includePrefixes: ['/news/'], excludePrefixes: [] }
const budget = { maxPages: 10, maxDurationMs: 60_000, requestDelayMs: 10 }

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-crawl-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

const fetched = (url: string, foundFrom?: string): FetchedPage => ({
  url,
  ...(foundFrom ? { foundFrom } : {}),
  status: 'fetched',
  content: { title: '标题', text: '正文', section: '/news/', tables: [], attachments: [] },
  fetchedAt: '2026-11-26T00:00:00.000Z',
})

const skipped = (url: string, reason: SkippedPage['reason']): SkippedPage => ({ url, status: 'skipped', reason })

test('创建任务并逐条追加事件，恢复后校验完整', (t) => {
  const directory = temporaryDirectory(t)
  const task = createCrawlTask(directory, { type: 'task/start', entry: scope.entry, scope, budget })
  const log = new CrawlLog(task)
  log.append({ type: 'page/discovered', url: 'https://example.com/news/1', foundFrom: scope.entry })
  log.append({ type: 'page/result', url: 'https://example.com/news/1', record: fetched('https://example.com/news/1', scope.entry) })
  log.append({ type: 'task/end', reason: 'completed', summary: { discovered: 1, fetched: 1, skipped: 0, failed: 0 } })

  const restored = loadCrawlTask(directory, task.id)
  assert.equal(restored.events.length, 4)
  assert.equal(restored.events[0].payload.type, 'task/start')
  assert.equal(restored.events.at(-1)?.payload.type, 'task/end')
  const result = restored.events[2].payload
  assert.equal(result.type === 'page/result' ? result.record.status : undefined, 'fetched')
  assert.equal(result.type === 'page/result' && result.record.status === 'fetched' ? result.record.content.title : undefined, '标题')
})

test('损坏的记录被拒绝：空行、坏 JSON、seq 不连续、非 task/start 开头', (t) => {
  const directory = temporaryDirectory(t)
  const task = createCrawlTask(directory, { type: 'task/start', entry: scope.entry, scope, budget })
  const good = readFileSync(task.path, 'utf8')

  writeFileSync(task.path, good + '\n')
  assert.throws(() => loadCrawlTask(directory, task.id), /为空/)
  writeFileSync(task.path, good + 'not json\n')
  assert.throws(() => loadCrawlTask(directory, task.id), /不是有效 JSON/)
  writeFileSync(task.path, good + JSON.stringify({ seq: 99, time: '2026-11-26T00:00:00.000Z', payload: { type: 'page/discovered', url: 'x' } }) + '\n')
  assert.throws(() => loadCrawlTask(directory, task.id), /序号无效/)
  // 清空后只有一个 page 事件：缺少 task/start
  writeFileSync(task.path, JSON.stringify({ seq: 1, time: '2026-11-26T00:00:00.000Z', payload: { type: 'page/discovered', url: 'x' } }) + '\n')
  assert.throws(() => loadCrawlTask(directory, task.id), /缺少 task\/start/)
  // 恢复原文件，继续可用
  writeFileSync(task.path, good)
  assert.doesNotThrow(() => loadCrawlTask(directory, task.id))
})

test('task/end 之后不允许追加事件，防止完成后继续写入', (t) => {
  const directory = temporaryDirectory(t)
  const task = createCrawlTask(directory, { type: 'task/start', entry: scope.entry, scope, budget })
  const log = new CrawlLog(task)
  log.append({ type: 'task/end', reason: 'completed', summary: { discovered: 0, fetched: 0, skipped: 0, failed: 0 } })
  writeFileSync(task.path, readFileSync(task.path, 'utf8')
    + JSON.stringify({ seq: 3, time: '2026-11-26T00:00:00.000Z', payload: { type: 'page/discovered', url: 'x' } }) + '\n')
  assert.throws(() => loadCrawlTask(directory, task.id), /task\/end 之后仍有事件/)
})

test('文件锁互斥：运行期间外部无法加锁，解锁后可以', (t) => {
  const directory = temporaryDirectory(t)
  const task = createCrawlTask(directory, { type: 'task/start', entry: scope.entry, scope, budget })
  const unlock = lockCrawlTask(directory, task.id)
  assert.throws(() => lockCrawlTask(directory, task.id), /已被锁定/)
  unlock()
  const again = lockCrawlTask(directory, task.id)
  again()
  assert.doesNotThrow(() => loadCrawlTask(directory, task.id))
})

test('旧任务无 canonicalUrl 可加载，新字段类型非法被拒', (t) => {
  const directory = temporaryDirectory(t)
  const task = createCrawlTask(directory, { type: 'task/start', entry: scope.entry, scope, budget })
  const log = new CrawlLog(task)
  log.append({ type: 'page/result', url: 'https://example.com/news/1', record: fetched('https://example.com/news/1') })
  log.append({
    type: 'page/result', url: 'https://example.com/news/2', record: {
      ...fetched('https://example.com/news/2'),
      canonicalUrl: 'https://example.com/news/real',
    },
  })
  assert.equal(loadCrawlTask(directory, task.id).events.length, 3)

  writeFileSync(task.path, readFileSync(task.path, 'utf8')
    + JSON.stringify({
      seq: 4, time: '2026-11-26T00:00:00.000Z',
      payload: { type: 'page/result', url: 'https://example.com/news/3', record: { ...fetched('https://example.com/news/3'), canonicalUrl: 1 } },
    }) + '\n')
  assert.throws(() => loadCrawlTask(directory, task.id), /事件结构或序号无效/)
})

test('跳过页记录原因，删除任务清理目录', (t) => {
  const directory = temporaryDirectory(t)
  const task = createCrawlTask(directory, { type: 'task/start', entry: scope.entry, scope, budget })
  const log = new CrawlLog(task)
  log.append({ type: 'page/result', url: 'https://other.example/x', record: skipped('https://other.example/x', 'js_required') })
  const restored = loadCrawlTask(directory, task.id)
  const result = restored.events[1].payload as Extract<CrawlEvent['payload'], { type: 'page/result' }>
  assert.equal(result.record.status, 'skipped')
  assert.equal((result.record as SkippedPage).reason, 'js_required')

  deleteCrawlTask(directory, task.id)
  assert.throws(() => loadCrawlTask(directory, task.id), /不存在/)
  // 未结束的任务也可删除（用户显式放弃）
  const task2 = createCrawlTask(directory, { type: 'task/start', entry: scope.entry, scope, budget })
  deleteCrawlTask(directory, task2.id)
  assert.throws(() => loadCrawlTask(directory, task2.id), /不存在/)
})
