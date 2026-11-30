import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { addAccount } from '../src/local-accounts.ts'
import { createLocalServer } from '../src/local-server.ts'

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
      return { content: `见[抓取详情](${article})` }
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
