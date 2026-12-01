import assert from 'node:assert/strict'
import { once } from 'node:events'
import { unlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { addAccount } from '../src/local-accounts.ts'
import { createLocalServer } from '../src/local-server.ts'
import { createCrawlTask, loadCrawlTask } from '../src/web/crawl/store.ts'

test('网页账号可停止和继续抓取、下载结果、查询来源，其他账号无法访问', { timeout: 10000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-local-crawl-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'sessions')
  const alicePassword = addAccount(directory, 'alice')
  const bobPassword = addAccount(directory, 'bob')
  const entry = 'https://example.com/news/'
  const article = entry + 'article'
  const robots = new URL('/robots.txt', entry).href
  const waiting = Promise.withResolvers<void>()
  let reads = 0
  let taskId = ''
  const server = createLocalServer({
    llm: { async complete({ messages, tools }) {
      assert(tools.some(tool => tool.name === 'crawl_query'))
      if (messages.at(-1)?.role !== 'tool') {
        return { toolCalls: [{ id: 'read-crawl', name: 'crawl_query', arguments: { task_id: taskId } }] }
      }
      assert.equal(JSON.parse(messages.at(-1)!.content).sources[0].url, article)
      return { content: `见[抓取详情](${article})〔原文：可核对的正文。〕` }
    } },
    webOptions: { apiKey: 'fixture', async readPage(url, signal) {
      if (url === robots) return { url, status: 404, contentType: '', text: '' }
      if (url === entry) return { url, status: 200, contentType: 'text/html', text: '<a href="/news/article">详情</a>' }
      assert.equal(url, article)
      if (++reads === 1) {
        waiting.resolve()
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      }
      return { url, status: 200, contentType: 'text/html', text: `<title>详情公告</title><p>${'可核对的正文。'.repeat(50)}</p>` }
    } },
  }, directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = (path: string, cookie = '', method = 'GET', body?: unknown) => fetch(origin + path, {
    method, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const login = async (username: string, password: string) => {
    const response = await call('/api/auth/login', '', 'POST', { username, password })
    assert.equal(response.status, 200)
    return response.headers.get('Set-Cookie')!.split(';')[0]
  }
  const waitFor = async (cookie: string, id: string, desired: string) => {
    for (let count = 0; count < 100; count++) {
      const result = await (await call('/api/crawls/' + id, cookie)).json()
      if (result.status === desired) return result
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.fail(`任务未进入 ${desired}`)
  }
  try {
    assert.equal((await call('/api/crawls')).status, 401)
    const alice = await login('alice', alicePassword)
    const bob = await login('bob', bobPassword)
    const created = await call('/api/crawls', alice, 'POST', { entry, browser: false, maxPages: 3 })
    assert.equal(created.status, 201)
    taskId = (await created.json()).id
    await waiting.promise
    assert.deepEqual(await (await call('/api/crawls', bob)).json(), [])
    assert.equal((await call(`/api/crawls/${taskId}/export`, bob)).status, 404)
    assert.equal((await call(`/api/crawls/${taskId}/stop`, bob, 'POST')).status, 404)
    assert.equal((await call(`/api/crawls/${taskId}/stop`, alice, 'POST')).status, 200)
    await waitFor(alice, taskId, 'stopped')
    assert.equal((await call(`/api/crawls/${taskId}/resume`, alice, 'POST')).status, 200)
    const finished = await waitFor(alice, taskId, 'completed')
    assert.deepEqual(finished.counts, { discovered: 2, fetched: 1, skipped: 1, failed: 0 })
    const exported = await call(`/api/crawls/${taskId}/export`, alice)
    assert.match(exported.headers.get('Content-Disposition')!, /^attachment/)
    assert.equal((await exported.json()).pages.at(-1).url, article)
    const { id } = await (await call('/api/sessions', alice, 'POST')).json()
    const reply = await call(`/api/sessions/${id}/messages`, alice, 'POST', { content: `查抓取任务 ${taskId}` })
    assert.equal(reply.status, 200)
    assert.equal((await reply.json()).messages.at(-1).citations[0].url, article)
  } finally {
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  }
})

test('抓取进度流实时推送事件，报告导出为 Markdown', { timeout: 10000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-local-crawl-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'sessions')
  const password = addAccount(directory, 'owner')
  const entry = 'https://example.com/news/'
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const server = createLocalServer({
    llm: { async complete() { return { content: 'ok' } } },
    webOptions: { apiKey: 'fixture', async readPage(url) {
      if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
      if (url === entry) return { url, status: 200, contentType: 'text/html', text: '<a href="/news/a">详情</a>' }
      if (url.endsWith('/news/a')) {
        started.resolve()
        await release.promise
        return { url, status: 200, contentType: 'text/html', text: `<title>详情公告</title><p>${'可核对的正文。'.repeat(60)}</p>` }
      }
      return { url, status: 200, contentType: 'text/html', text: '' }
    } },
  }, directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const login = await fetch(origin + '/api/auth/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password }),
  })
  const cookie = login.headers.get('Set-Cookie')!.split(';')[0]
  const call = (path: string, method = 'GET', body?: unknown) => fetch(origin + path, {
    method, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  try {
    const created = await call('/api/crawls', 'POST', { entry, browser: false, maxPages: 3 })
    const { id } = await created.json()
    // 订阅进度流:先收到当前摘要,任务推进时收到 progress 事件。
    const eventsResponse = await call(`/api/crawls/${id}/events`)
    assert.equal(eventsResponse.status, 200)
    assert.match(eventsResponse.headers.get('content-type')!, /ndjson/)
    const consume = (async () => {
      const text = await eventsResponse.text()
      return text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
    })()
    await started.promise
    release.resolve()
    const events = await consume
    assert.equal(events[0].id, id)
    assert.ok(events.some(event => event.type === 'progress' || event.type === 'end'))
    // 报告导出:Markdown 含四态汇总、页面详情与来源链接。
    const report = await call(`/api/crawls/${id}/report`)
    assert.equal(report.status, 200)
    assert.match(report.headers.get('content-type')!, /markdown/)
    assert.match(report.headers.get('content-disposition')!, /\.md/)
    const markdown = await report.text()
    assert.match(markdown, /^# 抓取报告/)
    assert.match(markdown, /入口：https:\/\/example\.com\/news\//)
    assert.match(markdown, /已抓 1/)
    assert.match(markdown, /详情公告/)
    assert.match(markdown, /网址：https:\/\/example\.com\/news\/a/)
    assert.doesNotMatch(markdown, /running/)
  } finally {
    release.resolve()
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  }
})

test('canonical 副本场景：报告与 Agent 引用都指向实际读取的副本', { timeout: 10000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-local-crawl-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'sessions')
  const password = addAccount(directory, 'owner')
  const entry = 'https://example.com/news/'
  const original = entry + 'original'
  const copy = entry + 'copy'
  const robots = new URL('/robots.txt', entry).href
  let taskId = ''
  const server = createLocalServer({
    llm: { async complete({ messages, tools }) {
      assert(tools.some(tool => tool.name === 'crawl_query'))
      if (messages.at(-1)?.role !== 'tool') {
        return { toolCalls: [{ id: 'read-crawl', name: 'crawl_query', arguments: { task_id: taskId } }] }
      }
      const result = JSON.parse(messages.at(-1)!.content) as { sources: { url: string }[] }
      assert.equal(result.sources[0].url, copy)
      assert.ok(!result.sources.some(source => source.url === original))
      return { content: `见[副本](${copy})` }
    } },
    webOptions: { apiKey: 'fixture', async readPage(url) {
      if (url === robots) return { url, status: 404, contentType: '', text: '' }
      if (url === entry) {
        return {
          url, status: 200, contentType: 'text/html',
          text: '<a href="/news/original">原版</a><a href="/news/copy">副本</a>',
        }
      }
      if (url === original) return { url, status: 404, contentType: 'text/html', text: '' }
      assert.equal(url, copy)
      return {
        url, status: 200, contentType: 'text/html',
        text: `<title>副本公告</title><link rel="canonical" href="${original}"><p>${'可核对的正文。'.repeat(50)}</p>`,
      }
    } },
  }, directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = (path: string, cookie = '', method = 'GET', body?: unknown) => fetch(origin + path, {
    method, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  try {
    const login = await call('/api/auth/login', '', 'POST', { username: 'owner', password })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('Set-Cookie')!.split(';')[0]
    const created = await call('/api/crawls', cookie, 'POST', { entry, browser: false, maxPages: 5 })
    assert.equal(created.status, 201)
    taskId = (await created.json()).id
    let view: { status: string; counts: { fetched: number }; pages: { status: string; url: string; canonicalUrl?: string }[] } | undefined
    for (let count = 0; count < 100; count++) {
      view = await (await call('/api/crawls/' + taskId, cookie)).json()
      if (view?.status === 'completed') break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(view?.status, 'completed')
    assert.equal(view?.counts.fetched, 1)
    const fetched = view?.pages.find(page => page.status === 'fetched')
    assert.equal(fetched?.url, copy)
    assert.equal(fetched?.canonicalUrl, original)

    const report = await call(`/api/crawls/${taskId}/report`, cookie)
    const markdown = await report.text()
    assert.ok(markdown.includes(`网址：${copy}`))
    const exported = await (await call(`/api/crawls/${taskId}/export`, cookie)).json() as { pages: { status: string; url: string }[] }
    assert.equal(exported.pages.find(page => page.status === 'fetched')?.url, copy)

    const { id } = await (await call('/api/sessions', cookie, 'POST')).json() as { id: string }
    const reply = await call(`/api/sessions/${id}/messages`, cookie, 'POST', { content: `查抓取任务 ${taskId}` })
    assert.equal(reply.status, 200)
    const messages = (await reply.json()).messages as { citations?: { url: string }[] }[]
    assert.equal(messages.at(-1)?.citations?.[0]?.url, copy)
  } finally {
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  }
})

test('抓取任务异常时通过错误字段可见，任务未被终止且可恢复', { timeout: 10000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-local-crawl-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'sessions')
  const password = addAccount(directory, 'owner')
  const entry = 'https://example.com/news/'
  const robots = new URL('/robots.txt', entry).href
  const crawlDirectory = join(directory + '-crawls', 'owner')
  const task = createCrawlTask(crawlDirectory, {
    type: 'task/start', entry,
    scope: { entry, includePrefixes: [], excludePrefixes: [], browser: false },
    budget: { maxPages: 3, maxDurationMs: 60_000, requestDelayMs: 1 },
  })
  // Hold the task lock to make the first resume fail inside the runner.
  const lock = join(crawlDirectory, task.id, 'task.jsonl.lock')
  writeFileSync(lock, '')
  const server = createLocalServer({
    llm: { async complete() { return { content: '不应调用' } } },
    webOptions: { apiKey: 'fixture', async readPage(url) {
      if (url === robots) return { url, status: 404, contentType: '', text: '' }
      assert.equal(url, entry)
      return { url, status: 200, contentType: 'text/html', text: `<title>公告</title><p>${'可核对的正文。'.repeat(80)}</p>` }
    } },
  }, directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = (path: string, cookie = '', method = 'GET', body?: unknown) => fetch(origin + path, {
    method, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  try {
    const login = await call('/api/auth/login', '', 'POST', { username: 'owner', password })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('Set-Cookie')!.split(';')[0]
    assert.equal((await call(`/api/crawls/${task.id}/resume`, cookie, 'POST')).status, 200)
    let listed: { id: string; error?: string }[] = []
    for (let count = 0; count < 100; count++) {
      listed = await (await call('/api/crawls', cookie)).json()
      if (listed.find(item => item.id === task.id)?.error) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(listed.find(item => item.id === task.id)?.error, '抓取任务异常结束，可稍后继续')
    assert.notEqual(loadCrawlTask(crawlDirectory, task.id).events.at(-1)?.payload.type, 'task/end')

    unlinkSync(lock)
    for (let count = 0; count < 100; count++) {
      const resumed = await call(`/api/crawls/${task.id}/resume`, cookie, 'POST')
      if (resumed.status === 200) break
      assert.equal(resumed.status, 409)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    let detail: { status: string; error?: string; counts: { fetched: number } } | undefined
    for (let count = 0; count < 100; count++) {
      detail = await (await call(`/api/crawls/${task.id}`, cookie)).json()
      if (detail?.status === 'completed') break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(detail?.status, 'completed')
    assert.equal(detail?.counts.fetched, 1)
    assert.equal(detail?.error, undefined)
  } finally {
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  }
})
