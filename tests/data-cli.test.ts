import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createSessionRecord } from '../src/core/session/store.ts'
import { collectData, pruneData } from '../src/data-cli.ts'
import { createCrawlTask } from '../src/web/crawl/store.ts'

const day = 24 * 60 * 60 * 1000
const scope = { entry: 'https://example.com/', includePrefixes: [], excludePrefixes: [] }
const budget = { maxPages: 10, maxDurationMs: 60_000, requestDelayMs: 10 }

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-data-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function setOld(path: string, now: number): Date {
  const old = new Date(now - 40 * day)
  utimesSync(path, old, old)
  return old
}

function endCrawl(directory: string, id: string, now: number): void {
  const path = join(directory, id, 'task.jsonl')
  const old = new Date(now - 40 * day)
  appendFileSync(path, JSON.stringify({
    seq: 2,
    time: old.toISOString(),
    payload: { type: 'task/end', reason: 'completed', summary: { discovered: 0, fetched: 0, skipped: 0, failed: 0 } },
  }) + '\n')
  utimesSync(path, old, old)
}

test('统计会话、抓取任务与账号，并区分持锁和未结束任务', (t) => {
  const root = temporaryDirectory(t)
  const now = Date.now()
  const sessions = join(root, 'sessions')
  const crawls = join(root, 'crawls')

  createSessionRecord(sessions, 'old-session')
  setOld(join(sessions, 'old-session', 'session.jsonl'), now)
  createSessionRecord(sessions, 'fresh-session')

  const lockedSession = createSessionRecord(sessions, 'locked-session')
  writeFileSync(lockedSession.path + '.lock', '1\n')
  setOld(lockedSession.path, now)

  const userSessions = join(root, 'browser-sessions-users', 'alice')
  createSessionRecord(userSessions, 'user-old')
  setOld(join(userSessions, 'user-old', 'session.jsonl'), now)

  const oldCrawl = createCrawlTask(crawls, { type: 'task/start', entry: scope.entry, scope, budget }, 'old-crawl')
  endCrawl(crawls, oldCrawl.id, now)
  const freshCrawl = createCrawlTask(crawls, { type: 'task/start', entry: scope.entry, scope, budget }, 'fresh-crawl')
  appendFileSync(freshCrawl.path, JSON.stringify({
    seq: 2,
    time: new Date(now).toISOString(),
    payload: { type: 'task/end', reason: 'completed', summary: { discovered: 0, fetched: 0, skipped: 0, failed: 0 } },
  }) + '\n')
  const openCrawl = createCrawlTask(crawls, { type: 'task/start', entry: scope.entry, scope, budget }, 'open-crawl')
  setOld(openCrawl.path, now)
  const lockedCrawl = createCrawlTask(crawls, { type: 'task/start', entry: scope.entry, scope, budget }, 'locked-crawl')
  endCrawl(crawls, lockedCrawl.id, now)
  writeFileSync(lockedCrawl.path + '.lock', '1\n')

  const userCrawls = join(root, 'browser-sessions-crawls', 'bob')
  const bobCrawl = createCrawlTask(userCrawls, { type: 'task/start', entry: scope.entry, scope, budget }, 'bob-crawl')
  endCrawl(userCrawls, bobCrawl.id, now)

  mkdirSync(join(root, 'browser-sessions-accounts'), { recursive: true })
  writeFileSync(join(root, 'browser-sessions-accounts', 'alice.json'), '{}')

  const stats = collectData(root)
  assert.equal(stats.accountCount, 1)
  assert.equal(stats.sessionCount, 4)
  assert.equal(stats.crawlCount, 5)
  const sessionScope = stats.scopes.find(item => item.directory === sessions)
  const crawlScope = stats.scopes.find(item => item.directory === crawls)
  assert.deepEqual([sessionScope?.count, sessionScope?.locked], [3, 1])
  assert.deepEqual([crawlScope?.count, crawlScope?.unfinished, crawlScope?.locked], [4, 1, 1])
})

test('prune 默认 dry-run，只清理过期且未持锁、已结束的记录', (t) => {
  const root = temporaryDirectory(t)
  const now = Date.now()
  const sessions = join(root, 'sessions')
  const crawls = join(root, 'crawls')

  const old = createSessionRecord(sessions, 'old-session')
  setOld(old.path, now)
  const fresh = createSessionRecord(sessions, 'fresh-session')
  const locked = createSessionRecord(sessions, 'locked-session')
  writeFileSync(locked.path + '.lock', '1\n')
  setOld(locked.path, now)

  const oldCrawl = createCrawlTask(crawls, { type: 'task/start', entry: scope.entry, scope, budget }, 'old-crawl')
  endCrawl(crawls, oldCrawl.id, now)
  const freshCrawl = createCrawlTask(crawls, { type: 'task/start', entry: scope.entry, scope, budget }, 'fresh-crawl')
  appendFileSync(freshCrawl.path, JSON.stringify({
    seq: 2,
    time: new Date(now).toISOString(),
    payload: { type: 'task/end', reason: 'completed', summary: { discovered: 0, fetched: 0, skipped: 0, failed: 0 } },
  }) + '\n')
  const openCrawl = createCrawlTask(crawls, { type: 'task/start', entry: scope.entry, scope, budget }, 'open-crawl')
  setOld(openCrawl.path, now)

  const dry = pruneData(root, { days: 30, now })
  assert.deepEqual(dry.candidates.map(item => item.id).sort(), ['old-crawl', 'old-session'])
  assert.equal(dry.deleted, 0)
  assert.equal(dry.skipped['持锁，可能正在使用'], 1)
  assert.equal(dry.skipped['抓取未结束，可继续'], 1)
  assert.equal(dry.skipped['未超过保留天数'], 2)
  assert.ok(existsSync(old.path))
  assert.ok(existsSync(oldCrawl.path))

  const applied = pruneData(root, { days: 30, now, apply: true })
  assert.equal(applied.deleted, 2)
  assert.equal(applied.failed.length, 0)
  assert.equal(existsSync(join(sessions, 'old-session')), false)
  assert.equal(existsSync(join(crawls, 'old-crawl')), false)
  assert.ok(existsSync(fresh.path))
  assert.ok(existsSync(locked.path))
  assert.ok(existsSync(openCrawl.path))
})

test('prune 拒绝无效保留天数', (t) => {
  const root = temporaryDirectory(t)
  assert.throws(() => pruneData(root, { days: 0 }), /--days 需要正数/)
  assert.throws(() => pruneData(root, { days: Number.NaN }), /--days 需要正数/)
})
