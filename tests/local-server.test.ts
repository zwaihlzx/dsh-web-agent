import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { Llm } from '../src/core/index.ts'
import { createSessionRecord, lockSessionRecord } from '../src/core/session/store.ts'
import { addAccount } from '../src/local-accounts.ts'
import { createLocalServer } from '../src/local-server.ts'
import { resolveCitation } from '../src/ui/answer.js'
import type { WebPluginOptions } from '../src/web/plugin.ts'

async function temporaryDirectory(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-local-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function start(directory: string, llm: Llm, webOptions: WebPluginOptions = { apiKey: 'fixture' }, password = addAccount(directory, 'owner')) {
  const server = createLocalServer({ llm, webOptions }, directory)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const login = (username: string, password: string) => fetch(origin + '/api/auth/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  const owner = await login('owner', password)
  assert.equal(owner.status, 200)
  const cookie = owner.headers.get('set-cookie')!.split(';')[0]
  return {
    origin,
    login,
    cookie,
    password,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
    get: (path: string) => fetch(origin + path, { headers: { Cookie: cookie } }),
    post: (path: string, content?: string) => fetch(origin + path, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
      body: content === undefined ? undefined : JSON.stringify({ content }),
    }),
  }
}

const sessionsPath = '/api/sessions'
const pdfUrl = 'https://example.com/document'
const missingUrl = 'https://example.com/missing'
const snippetUrl = 'https://example.com/snippet'

test('登录保护会话，账号之间隔离读写和停止操作，退出立即撤销 Cookie', { timeout: 5000 }, async (t) => {
  const directory = join(await temporaryDirectory(t), 'browser-sessions')
  const original = createSessionRecord(directory, 'legacy-record')
  const alicePassword = addAccount(directory, 'alice')
  const bobPassword = addAccount(directory, 'bob')
  assert.throws(() => addAccount(directory, 'alice'), /已存在/)
  assert.throws(() => addAccount(directory, '../outside'), /账号需为/)
  assert.equal((await readFile(join(directory + '-accounts', 'alice.json'), 'utf8')).includes(alicePassword), false)
  const entered = Promise.withResolvers<void>()
  const server = await start(directory, { async complete({ messages, signal }) {
    if (messages.at(-1)?.content !== '暂停在模型里') return { content: '私人回答' }
    entered.resolve()
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  } })
  const as = (cookie: string, path: string, method = 'GET', body?: unknown) => fetch(server.origin + path, {
    method,
    headers: { Cookie: cookie, Origin: server.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  try {
    const unauthenticated = await fetch(server.origin + '/', { redirect: 'manual' })
    assert.equal(unauthenticated.headers.get('location'), '/login')
    assert.match(await (await fetch(server.origin + '/login')).text(), /type="password"/)
    assert.equal((await as('', sessionsPath)).status, 401)
    assert.equal((await as('', sessionsPath, 'POST')).status, 401)
    assert.equal((await as('', sessionsPath + '/legacy-record', 'DELETE')).status, 401)
    assert.equal((await server.login('alice', bobPassword)).status, 401)
    assert.equal((await server.login('nobody', bobPassword)).status, 401)
    const login = await server.login('alice', alicePassword)
    const setCookie = login.headers.get('set-cookie')!
    assert.equal(login.status, 200)
    assert.match(setCookie, /HttpOnly; SameSite=Strict; Max-Age=28800/)
    const alice = setCookie.split(';')[0]
    const bob = (await server.login('bob', bobPassword)).headers.get('set-cookie')!.split(';')[0]
    assert.deepEqual(await (await as(alice, '/api/auth/me')).json(), { username: 'alice' })
    assert.deepEqual(await (await as(alice, sessionsPath)).json(), [])
    assert.equal((await as(alice, sessionsPath + '/' + original.id)).status, 404)
    assert.equal((await server.get(sessionsPath + '/' + original.id)).status, 200)

    const { id } = await (await as(alice, sessionsPath, 'POST')).json()
    const path = `${sessionsPath}/${id}`
    assert.equal((await as(alice, path + '/messages', 'POST', { content: '私人问题' })).status, 200)
    assert.match(await (await as(alice, path)).text(), /私人回答/)
    assert.deepEqual(await (await as(bob, sessionsPath)).json(), [])
    assert.equal((await as(bob, path)).status, 404)
    assert.equal((await as(bob, path, 'DELETE')).status, 404)
    assert.equal((await as(bob, path + '/messages', 'POST', { content: '测试' })).status, 404)
    assert.equal((await as(bob, path + '/messages/stream', 'POST', { content: '测试' })).status, 404)

    const pending = as(alice, path + '/messages', 'POST', { content: '暂停在模型里' })
    await entered.promise
    assert.equal((await as(bob, path + '/messages/stop', 'POST')).status, 404)
    assert.equal((await as(bob, path + '/messages', 'POST', { content: '测试' })).status, 404)
    const signedOut = await as(alice, '/api/auth/logout', 'POST')
    assert.match(signedOut.headers.get('set-cookie')!, /Max-Age=0/)
    assert.equal((await (await pending).json()).code, 'turn_cancelled')
    assert.equal((await as(alice, path)).status, 401)
    const relogin = (await server.login('alice', alicePassword)).headers.get('set-cookie')!.split(';')[0]
    assert.notEqual(relogin, alice)
    assert.match(await (await as(relogin, path)).text(), /私人回答/)
  } finally {
    await server.close()
  }
})

test('同一账号连续登录失败会被限流，成功登录清零且不影响其他账号', { timeout: 5000 }, async (t) => {
  const directory = join(await temporaryDirectory(t), 'browser-sessions')
  const alicePassword = addAccount(directory, 'alice')
  const bobPassword = addAccount(directory, 'bob')
  const server = await start(directory, { async complete() { assert.fail('登录测试无需调用模型') } })
  t.after(server.close)
  const wrong = 'wrong-password-123'

  for (let attempt = 0; attempt < 4; attempt++) assert.equal((await server.login('alice', wrong)).status, 401)
  assert.equal((await server.login('alice', alicePassword)).status, 200)
  // 成功登录清除失败计数，后续错误仍按普通失败返回。
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await server.login('alice', wrong)).status, 401)
  assert.equal((await server.login('alice', alicePassword)).status, 429)
  assert.equal((await server.login('bob', bobPassword)).status, 200)
})

test('自助注册后自动登录，禁止覆盖账号和访问 owner 历史', { timeout: 5000 }, async (t) => {
  const directory = join(await temporaryDirectory(t), 'browser-sessions')
  const original = createSessionRecord(directory, 'owner-history')
  const server = await start(directory, { async complete() { assert.fail('账号操作无需调用模型') } })
  t.after(server.close)
  const password = '本地注册示例密码 with spaces 2026, and 45 chars'
  const register = (username: string, password: string, origin = server.origin) => fetch(server.origin + '/api/auth/register', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  assert.match(await (await fetch(server.origin + '/login')).text(), /id="register-link" class=/)
  assert.match(await (await fetch(server.origin + '/register')).text(), /注册并登录/)
  assert.equal((await register('visitor', password, 'https://example.org')).status, 403)
  assert.equal((await register('owner', password)).status, 400)
  assert.equal((await register('../outside', password)).status, 400)
  assert.equal((await register('visitor', 'short')).status, 400)
  const attempts = await Promise.all([register('visitor', password), register('visitor', password)])
  assert.deepEqual(attempts.map(attempt => attempt.status).sort(), [201, 409])
  const created = attempts.find(attempt => attempt.status === 201)!
  assert.deepEqual(await created.json(), { username: 'visitor' })
  const cookie = created.headers.get('set-cookie')!.split(';')[0]
  const asNewUser = (path: string) => fetch(server.origin + path, { headers: { Cookie: cookie } })
  assert.deepEqual(await (await asNewUser('/api/auth/me')).json(), { username: 'visitor' })
  assert.deepEqual(await (await asNewUser(sessionsPath)).json(), [])
  assert.equal((await asNewUser(sessionsPath + '/' + original.id)).status, 404)
  assert.equal((await register('visitor', 'replacement password')).status, 409)
  assert.equal((await server.login('visitor', 'replacement password')).status, 401)
  assert.equal((await server.login('visitor', password)).status, 200)
  assert.equal((await readFile(join(directory + '-accounts', 'visitor.json'), 'utf8')).includes(password), false)
})

test('HTTPS 代理模式验证站点来源并使用 Secure 登录 Cookie', async (t) => {
  const directory = join(await temporaryDirectory(t), 'browser-sessions')
  const password = addAccount(directory, 'owner')
  const config = { llm: { async complete() { return { content: '' } } }, webOptions: { apiKey: 'fixture' } }
  assert.throws(() => createLocalServer({ ...config, publicOrigin: 'http://research.example.org' }, directory), /HTTPS/)
  const publicOrigin = 'https://research.example.org'
  const server = createLocalServer({ ...config, publicOrigin }, directory)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const call = (path: string, method: string, headers: Record<string, string>, body?: string, listener = server) =>
    new Promise<{ status: number | undefined; cookie: string | undefined; location: string | undefined }>((resolve, reject) => {
      const client = request({ host: '127.0.0.1', port: (listener.address() as AddressInfo).port, path, method, headers }, (response) => {
        response.resume()
        resolve({ status: response.statusCode, cookie: response.headers['set-cookie']?.[0], location: response.headers.location })
      })
      client.on('error', reject)
      client.end(body)
    })
  const host = 'research.example.org'
  const browser = await call('/', 'GET', { Host: host, 'Sec-Fetch-Site': 'cross-site' })
  assert.equal(browser.location, '/login')
  const body = JSON.stringify({ username: 'owner', password })
  const headers = { Host: host, 'Content-Type': 'application/json' }
  const foreign = await call('/api/auth/login', 'POST', { ...headers, Origin: 'http://research.example.org' }, body)
  assert.equal(foreign.status, 403)
  const accepted = await call('/api/auth/login', 'POST', { ...headers, Origin: publicOrigin }, body)
  assert.equal(accepted.status, 200)
  assert.match(accepted.cookie!, /; Secure$/)
  const registration = JSON.stringify({ username: 'guest', password: 'valid long password' })
  assert.equal((await call('/register', 'GET', { Host: host })).location, '/login')
  assert.equal((await call('/api/auth/register', 'POST', { ...headers, Origin: publicOrigin }, registration)).status, 404)
  const enabled = createLocalServer({ ...config, publicOrigin, allowRegistration: true }, directory)
  await new Promise<void>(resolve => enabled.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => enabled.close(() => resolve())))
  const registered = await call('/api/auth/register', 'POST', { ...headers, Origin: publicOrigin }, registration, enabled)
  assert.equal(registered.status, 201)
  assert.match(registered.cookie!, /; Secure$/)
})

test('删除只移除指定会话，拒绝无来源、跨来源和符号链接', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const server = await start(directory, { async complete() { return { content: '测试回答' } } })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const other = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${id}`
    const record = join(directory, id, 'session.jsonl')
    const sibling = join(directory, id, 'other.txt')
    const linked = join(directory, 'linked')
    const original = await server.post(path + '/messages', '测试问题')
    assert.equal(original.status, 200)
    await original.json()
    const content = await readFile(record, 'utf8')
    assert.match(content, /测试回答/)
    await writeFile(sibling, '不能删除的文件')
    await symlink(join(directory, id), linked, 'dir')
    const remove = (target: string, origin = server.origin) => fetch(server.origin + target, {
      method: 'DELETE', headers: { Origin: origin, Cookie: server.cookie },
    })
    assert.equal((await fetch(server.origin + path, { method: 'DELETE', headers: { Cookie: server.cookie } })).status, 403)
    assert.equal((await remove(path, 'https://example.org')).status, 403)
    assert.equal((await remove(sessionsPath + '/linked')).status, 409)
    assert.equal(await readFile(record, 'utf8'), content)
    const deleted = await remove(path)
    assert.equal(deleted.status, 200)
    assert.deepEqual(await deleted.json(), { deleted: true })
    assert.equal((await server.get(path)).status, 404)
    assert.equal((await remove(path)).status, 404)
    assert.equal((await server.get(`${sessionsPath}/${other.id}`)).status, 200)
    assert.equal(await readFile(sibling, 'utf8'), '不能删除的文件')
    // A session without extra files must leave no empty folder behind.
    assert.equal((await remove(`${sessionsPath}/${other.id}`)).status, 200)
    await assert.rejects(stat(join(directory, other.id)))
  } finally {
    await server.close()
  }
})

test('本地 API 创建、搜索和读取两类资料，重启后保留来源、trace 和上下文', { timeout: 5000 }, async (t) => {
  const directory = join(await temporaryDirectory(t), 'browser-sessions')
  const llm: Llm = { async complete({ messages }) {
    if (messages.at(-1)?.role === 'user') {
      if (messages.at(-1)?.content === '继续') {
        assert(messages.some(message => message.content === '第一份回答'))
        assert(messages.some(message => message.role === 'tool' && message.content.includes('PDF 第 2 页')))
        return { content: '已续聊' }
      }
      return { toolCalls: [
        { id: 'search', name: 'web_search', arguments: { query: '文档' } },
        { id: 'read', name: 'web_fetch', arguments: { url: pdfUrl } },
        { id: 'failed', name: 'web_fetch', arguments: { url: missingUrl } },
      ] }
    }
    return { content: '第一份回答' }
  } }
  const first = await start(directory, llm, {
    apiKey: 'never-expose-this-key',
    searchFetch: async () => Response.json({ results: [pdfUrl, missingUrl, snippetUrl].map(url => ({ title: url, url, content: '摘要' })) }),
    readPage: async url => ({
      url, status: url === pdfUrl ? 200 : 404, contentType: 'application/pdf', text: '',
      ...(url === pdfUrl ? { pdf: Buffer.from('fixture') } : {}),
    }),
    readPdf: async () => [{ page: 2, text: '证据正文\n[PDF 第 4 页]\n这一行属于第 2 页的正文。' }],
  })
  let path: string
  try {
    assert.deepEqual(await (await first.get(sessionsPath)).json(), [])
    const adapter = await first.get('/local-api.js')
    assert.equal(adapter.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.match(await adapter.text(), /export async function streamMessage/)
    const created = await first.post(sessionsPath)
    assert.equal(created.status, 201)
    const empty = await created.json()
    path = `${sessionsPath}/${empty.id}`
    assert.deepEqual(await (await first.get(path)).json(), empty)
    const result = await first.post(path + '/messages', '找资料')
    assert.equal(result.status, 200)
    const view = await result.json()
    assert.deepEqual(view.messages.map((message: { content: string }) => message.content), ['找资料', '第一份回答'])
    assert.deepEqual(view.sources.map((source: { status: string }) => source.status), ['read', 'error', 'snippet'])
    assert.deepEqual(view.sources[0].pages, [2])
    assert.equal(view.sources[0].kind, 'pdf')
    assert.deepEqual(view.messages[1].citations, [
      { url: pdfUrl, status: 'read', pages: [2] },
      { url: missingUrl, status: 'error', snippet: true },
      { url: snippetUrl, status: 'snippet' },
    ])
    assert.deepEqual(view.usage, { search: { used: 1, limit: 4 }, read: { used: 2, limit: 5, succeeded: 1 } })
    assert.equal(view.sources[1].issue.code, 'source_not_found')
    assert.doesNotMatch(view.sources[1].excerpt, /HTTP 404/)
    assert.equal(view.tools[2].status, 'error')
    assert.match(view.tools[2].error, /HTTP 404/)
    assert(!JSON.stringify(view).includes('never-expose-this-key'))
    const list = await (await first.get(sessionsPath)).json()
    assert.equal(list[0].title, '找资料')
    assert.equal(list[0].preview, '第一份回答')
  } finally {
    await first.close()
  }
  const second = await start(directory, llm, { apiKey: 'fixture' }, first.password)
  try {
    assert.equal((await fetch(second.origin + path, { headers: { Cookie: first.cookie } })).status, 401)
    const restored = await (await second.get(path)).json()
    assert.equal(restored.tools.length, 3)
    assert.equal(restored.sources[0].page, 2)
    assert.equal(restored.sources[1].issue.code, 'source_not_found')
    const result = await second.post(path + '/messages', '继续')
    assert.equal(result.status, 200)
    const continued = await result.json()
    assert.equal(continued.messages.at(-1).content, '已续聊')
    assert.deepEqual(continued.messages.at(-1).citations, [{ url: pdfUrl, status: 'read', pages: [2], earlier: true }])
    assert.deepEqual(continued.usage, { search: { used: 0, limit: 4 }, read: { used: 0, limit: 5, succeeded: 0 } })
    assert.equal(continued.tools.length, 3)
  } finally {
    await second.close()
  }
})

test('本地 API 限制来源、请求体和并行写入，模型失败后可续聊', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const entered = Promise.withResolvers<void>()
  const retry = Promise.withResolvers<void>()
  let calls = 0
  const server = await start(directory, { async complete({ messages }) {
    if (++calls === 1) {
      entered.resolve()
      await retry.promise
      throw new Error('provider-secret')
    }
    assert.deepEqual(messages.filter(message => message.role === 'user').map(message => message.content), ['再次尝试'])
    return { content: '恢复成功' }
  } })
  try {
    const foreign = await fetch(server.origin + sessionsPath, {
      method: 'POST', headers: { Origin: 'https://example.com', Cookie: server.cookie },
    })
    assert.equal(foreign.status, 403)
    assert.equal((await fetch(server.origin + sessionsPath, { method: 'POST' })).status, 403)
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
      request(server.origin + sessionsPath, { headers: { Host: 'example.com' } }, (response) => {
        response.resume()
        resolve(response.statusCode)
      }).on('error', reject).end()
    })
    assert.equal(wrongHost, 403)
    const created = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${created.id}`
    assert.equal((await server.get(sessionsPath + '/nonexistent')).status, 404)
    assert.equal((await server.post(path + '/messages', 'x'.repeat(2001))).status, 400)
    assert.equal((await server.post(path + '/messages', 'x'.repeat(17_000))).status, 413)
    const pending = server.post(path + '/messages', '第一次')
    await entered.promise
    const busy = await server.post(path + '/messages', '重复发送')
    assert.equal(busy.status, 409)
    assert.equal((await busy.json()).code, 'turn_busy')
    const deleteBusy = await fetch(server.origin + path, {
      method: 'DELETE', headers: { Origin: server.origin, Cookie: server.cookie },
    })
    assert.equal(deleteBusy.status, 409)
    assert.equal((await deleteBusy.json()).code, 'turn_busy')
    assert.equal((await server.get(path)).status, 409)
    retry.resolve()
    const failure = await pending
    assert.equal(failure.status, 502)
    const detail = await failure.json()
    assert.equal(detail.code, 'model_request_failed')
    assert.doesNotMatch(JSON.stringify(detail), /provider-secret/)
    const failedView = (await (await server.get(path)).json()).messages
    assert.doesNotMatch(JSON.stringify(failedView), /provider-secret/)
    assert.equal(failedView[1].failed, true)
    assert.deepEqual(detail.usage, { search: { used: 0, limit: 4 }, read: { used: 0, limit: 5, succeeded: 0 } })
    const resumed = await server.post(path + '/messages', '再次尝试')
    assert.equal(resumed.status, 200)
    assert.deepEqual((await resumed.json()).messages.map((message: { content: string }) => message.content), [
      '第一次', '本轮没有完成，请重试。如果持续失败，请检查本地服务。', '再次尝试', '恢复成功',
    ])
    assert.equal(calls, 2)
  } finally {
    retry.resolve()
    await server.close()
  }
})

test('资料部分失败时保留回答，超限拦截不增加本轮用量', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const base = 'https://example.com'
  const targets = ['article', 'missing.pdf', 'blocked', 'another', 'last', 'over-budget'].map(path => `${base}/${path}`)
  let searches = 0
  const reads: string[] = []
  const server = await start(directory, { async complete({ messages }) {
    if (messages.at(-1)?.role === 'tool') return { content: '已从网页找到依据，但未能读取 PDF。' }
    return { toolCalls: [
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `search-${index}`, name: 'web_search', arguments: { query: `文档-${index}` },
      })),
      ...targets.map((url, index) => ({ id: `read-${index}`, name: 'web_fetch', arguments: { url } })),
    ] }
  } }, {
    apiKey: 'fixture',
    duckDuckGo: async () => [],
    searchFetch: async () => {
      searches++
      return Response.json({ results: [] })
    },
    readPage: async (url) => {
      reads.push(url)
      if (url.endsWith('/robots.txt')) return { url, status: 200, contentType: 'text/plain', text: 'User-agent: *\nDisallow: /blocked' }
      return { url, status: url === targets[1] ? 404 : 200, contentType: 'text/plain', text: '网页证据' }
    },
  })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const response = await server.post(`${sessionsPath}/${id}/messages`, '请核对网页和 PDF')
    assert.equal(response.status, 200)
    const view = await response.json()
    assert.equal(view.messages.at(-1).content, '已从网页找到依据，但未能读取 PDF。')
    assert.equal(view.sources[0].status, 'read')
    assert.deepEqual(view.sources.filter(({ status }: { status: string }) => status === 'error').map(({ issue }: { issue: { code: string } }) => issue.code), [
      'source_not_found', 'site_blocked', 'read_limit',
    ])
    assert.equal(view.tools[4].code, 'search_limit')
    assert.deepEqual(view.usage, { search: { used: 4, limit: 4 }, read: { used: 5, limit: 5, succeeded: 3 } })
    assert.equal(searches, 4)
    assert.deepEqual(reads, [base + '/robots.txt', ...targets.slice(0, 5).filter((_url, index) => index !== 2)])
  } finally {
    await server.close()
  }
})

test('追问不调用工具时，只能引用本会话此前读到的正文；跳转来源合并为一张卡片', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const requested = 'https://example.com/guide'
  const final = 'https://example.com/guide/'
  const later = 'https://example.com/later'
  const network: string[] = []
  let searches = 0
  const server = await start(directory, { async complete({ messages }) {
    const last = messages.at(-1)!
    if (last.role === 'tool') return { content: '第一轮回答' }
    if (last.content === '找资料') return { toolCalls: [
      { id: 'search', name: 'web_search', arguments: { query: '指南' } },
      { id: 'read', name: 'web_fetch', arguments: { url: requested } },
      { id: 'failed', name: 'web_fetch', arguments: { url: missingUrl } },
    ] }
    if (last.content === '再读一份') return { toolCalls: [{ id: 'later', name: 'web_fetch', arguments: { url: later } }] }
    return { content: `沿用 [指南](${requested})〔原文：证据正文〕 与 [PDF](${final}#page=2)〔原文：证据正文〕` }
  } }, {
    apiKey: 'fixture',
    searchFetch: async () => {
      searches++
      return Response.json({ results: [requested, snippetUrl].map(url => ({ title: url, url, content: '摘要' })) })
    },
    readPage: async (url) => {
      network.push(url)
      if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
      if (url === requested) return { url: final, status: 301, contentType: '', text: '' }
      if (url === missingUrl) return { url, status: 404, contentType: 'text/html', text: '' }
      return { url, status: 200, contentType: 'application/pdf', text: '', pdf: Buffer.from('fixture') }
    },
    readPdf: async () => [{ page: 2, text: '证据正文' }],
  })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${id}/messages`
    const first = await (await server.post(path, '找资料')).json()
    assert.deepEqual(first.sources.map(({ url, status }: { url: string; status: string }) => [url, status]), [
      [final, 'read'], [snippetUrl, 'snippet'], [missingUrl, 'error'],
    ])
    assert.deepEqual(first.sources[0].aliases, [requested])
    assert.deepEqual(first.usage.read, { used: 2, limit: 5, succeeded: 1 })
    const networkBefore = network.length

    const followUp = await (await server.post(path, '哪条结论最弱？')).json()
    assert.equal(network.length, networkBefore)
    assert.equal(searches, 1)
    assert.equal(followUp.tools.length, 3)
    assert.deepEqual(followUp.messages.at(-1).evidence, [
      { label: '指南', url: `${final}#page=2`, quote: '证据正文' },
    ])
    const markdown = await (await server.get(`${sessionsPath}/${id}/export`)).text()
    assert.match(markdown, /### 原文证据/)
    assert.match(markdown, /> 证据正文/)
    assert.deepEqual(followUp.usage, { search: { used: 0, limit: 4 }, read: { used: 0, limit: 5, succeeded: 0 } })
    assert.deepEqual(followUp.messages.at(-1).citations, [
      { url: final, status: 'read', pages: [2], aliases: [requested], earlier: true },
    ])

    const third = await (await server.post(path, '再读一份')).json()
    assert.deepEqual(third.messages[3].citations, followUp.messages[3].citations)
    assert(!JSON.stringify(third.messages[1].citations).includes('earlier'))

    const other = await (await server.post(sessionsPath)).json()
    const isolated = await (await server.post(`${sessionsPath}/${other.id}/messages`, '哪条结论最弱？')).json()
    assert.deepEqual(isolated.messages.at(-1).citations, [])
  } finally {
    await server.close()
  }
})

async function readEvents(response: Response, onEvent?: (event: Record<string, any>) => void) {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const events: Record<string, any>[] = []
  let pending = ''
  const parse = (line: string) => {
    if (!line.trim()) return
    const event = JSON.parse(line)
    events.push(event)
    onEvent?.(event)
  }
  while (true) {
    const { done, value } = await reader.read()
    pending += decoder.decode(value, { stream: !done })
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    lines.forEach(parse)
    if (done) break
  }
  parse(pending)
  return events
}

function streamQuestion(server: Awaited<ReturnType<typeof start>>, path: string, content: string) {
  return fetch(server.origin + path + '/stream', {
    method: 'POST',
    headers: { Origin: server.origin, Cookie: server.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  })
}

test('进度流持续返回真实步骤，结果沿用原格式，进度不含参数或正文', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const server = await start(directory, { async complete({ messages }) {
    if (messages.at(-1)?.role === 'tool') return { content: '最终回答' }
    return { toolCalls: [
      { id: 'search', name: 'web_search', arguments: { query: 'secret-query' } },
      { id: 'read', name: 'web_fetch', arguments: { url: pdfUrl } },
    ] }
  } }, {
    apiKey: 'never-expose-this-key',
    searchFetch: async () => Response.json({ results: [{ title: '资料', url: pdfUrl, content: '摘要' }] }),
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'text/plain', text: '正文' },
  })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const response = await streamQuestion(server, `${sessionsPath}/${id}/messages`, '正常完成')
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type')!, /application\/x-ndjson/)
    const events = await readEvents(response)
    assert.deepEqual(events.map(event => event.type), ['start', 'progress', 'progress', 'progress', 'progress', 'result'])
    assert.deepEqual(events.filter(event => event.type === 'progress').map(({ phase, index }) => [phase, index]), [
      ['model', undefined], ['search', 1], ['read', 1], ['model', undefined],
    ])
    const progressText = JSON.stringify(events.slice(0, -1))
    assert.doesNotMatch(progressText, /secret-query|example\.com|never-expose|正文|arguments|content/)
    const result = events.at(-1)!
    assert.equal(result.messages.at(-1).content, '最终回答')
    assert.deepEqual(result.usage, { search: { used: 1, limit: 4 }, read: { used: 1, limit: 5, succeeded: 1 } })
    assert.equal(result.sources[0].status, 'read')
    assert.equal(result.tools.length, 2)
  } finally {
    await server.close()
  }
})

test('只有实际开始的读取显示进度，参数错误和超预算调用不计入', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const server = await start(directory, { async complete({ messages }) {
    if (messages.at(-1)?.role === 'tool') return { content: '完成' }
    return { toolCalls: [
      { id: 'invalid', name: 'web_fetch', arguments: {} },
      ...Array.from({ length: 6 }, (_, index) => ({
        id: `read-${index}`, name: 'web_fetch', arguments: { url: `https://example.com/${index}` },
      })),
    ] }
  } }, {
    apiKey: 'fixture',
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'text/plain', text: '正文' },
  })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const response = await streamQuestion(server, `${sessionsPath}/${id}/messages`, '检查预算')
    const events = await readEvents(response)
    assert.deepEqual(events.filter(event => event.phase === 'read').map(event => event.index), [1, 2, 3, 4, 5])
    const last = events.at(-1)!
    assert.equal(last.type, 'result')
    assert.deepEqual(last.usage.read, { used: 5, limit: 5, succeeded: 5 })
    assert.equal(last.tools[0].status, 'error')
    assert.equal(last.tools.at(-1).code, 'read_limit')
  } finally {
    await server.close()
  }
})

test('读取中停止会取消后续工具，保留旧回答，收尾后可继续提问', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const started = Promise.withResolvers<void>()
  const first = 'https://example.com/first'
  const second = 'https://example.com/second'
  const reads: string[] = []
  const server = await start(directory, { async complete({ messages }) {
    const last = messages.at(-1)!
    if (last.content === '旧问题') return { content: '旧回答' }
    if (last.content === '停止读取') return { toolCalls: [
      { id: 'first', name: 'web_fetch', arguments: { url: first } },
      { id: 'second', name: 'web_fetch', arguments: { url: second } },
    ] }
    return { content: '停止后的新回答' }
  } }, {
    apiKey: 'fixture',
    readPage: async (url, signal) => {
      reads.push(url)
      if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
      if (url === second) return { url, status: 200, contentType: 'text/plain', text: '不应读取' }
      started.resolve()
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${id}/messages`
    await server.post(path, '旧问题')
    const response = await streamQuestion(server, path, '停止读取')
    const eventsPromise = readEvents(response)
    await started.promise
    const duplicate = await server.post(path, '重复发送')
    assert.equal(duplicate.status, 409)
    assert.equal((await duplicate.json()).code, 'turn_busy')
    const stopping = await server.post(path + '/stop')
    assert.equal(stopping.status, 200)
    assert.deepEqual(await stopping.json(), { stopping: true })
    const events = await eventsPromise
    const last = events.at(-1)!
    assert.equal(last.type, 'error')
    assert.equal(last.code, 'turn_cancelled')
    assert(!reads.includes(second))
    assert.equal((await server.post(path + '/stop')).status, 409)
    const view = await (await server.get(`${sessionsPath}/${id}`)).json()
    assert.deepEqual(view.messages.map((message: { content: string }) => message.content), ['旧问题', '旧回答', '停止读取', '本轮没有完成，请重试。如果持续失败，请检查本地服务。'])
    const resumed = await server.post(path, '继续提问')
    assert.equal(resumed.status, 200)
    assert.equal((await resumed.json()).messages.at(-1).content, '停止后的新回答')
  } finally {
    await server.close()
  }
})

test('进度连接断开会取消读取，不启动下一次工具调用', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const started = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  const first = 'https://example.com/first'
  const second = 'https://example.com/second'
  const reads: string[] = []
  const server = await start(directory, { async complete() {
    return { toolCalls: [
      { id: 'first', name: 'web_fetch', arguments: { url: first } },
      { id: 'second', name: 'web_fetch', arguments: { url: second } },
    ] }
  } }, {
    apiKey: 'fixture',
    readPage: async (url, signal) => {
      reads.push(url)
      if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
      started.resolve()
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
        cancelled.resolve()
        reject(signal.reason)
      }, { once: true }))
    },
  })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const client = request(server.origin + `${sessionsPath}/${id}/messages/stream`, {
      method: 'POST', headers: { Origin: server.origin, Cookie: server.cookie, 'Content-Type': 'application/json' },
    })
    client.on('error', () => {})
    client.end(JSON.stringify({ content: '断开会取消' }))
    await started.promise
    client.destroy()
    await cancelled.promise
    await new Promise(resolve => setTimeout(resolve, 20))
    assert(!reads.includes(second))
    const restored = await server.get(`${sessionsPath}/${id}`)
    assert.equal(restored.status, 200)
    const view = await restored.json()
    assert.deepEqual(view.messages.map((message: { content: string }) => message.content), ['断开会取消', '本轮没有完成，请重试。如果持续失败，请检查本地服务。'])
  } finally {
    await server.close()
  }
})

test('同一入口先后指向不同 PDF 时页码不串用，旧回答不变，歧义入口不绑定', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const entry = 'https://example.com/manual'
  const oldPdf = 'https://example.com/manual-1999.pdf'
  const newPdf = 'https://example.com/manual-2026.pdf'
  let revision = 0
  const server = await start(directory, { async complete({ messages }) {
    const last = messages.at(-1)!
    if (last.role === 'tool') return { content: revision === 0 ? '旧版回答' : '新版回答' }
    if (last.content === '读旧版' || last.content === '读新版') return {
      toolCalls: [{ id: `read-${revision}`, name: 'web_fetch', arguments: { url: entry } }],
    }
    return { content: '零工具追问' }
  } }, {
    apiKey: 'fixture',
    readPage: async (url) => {
      if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
      const final = revision === 0 ? oldPdf : newPdf
      if (url === entry) return { url: final, status: 302, contentType: '', text: '' }
      return { url, status: 200, contentType: 'application/pdf', text: '', pdf: Buffer.from(url) }
    },
    readPdf: async buffer => buffer.toString() === oldPdf
      ? [{ page: 1, text: '旧版目录' }, { page: 4, text: '旧版正文' }]
      : [{ page: 2, text: '新版正文' }],
  })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${id}/messages`
    const first = await (await server.post(path, '读旧版')).json()
    assert.deepEqual(first.sources.map(({ url, pages, aliases }: any) => [url, pages, aliases]), [
      [oldPdf, [1, 4], [entry]],
    ])
    assert.deepEqual(first.messages[1].citations, [{ url: oldPdf, status: 'read', pages: [1, 4], aliases: [entry] }])

    revision = 1
    const second = await (await server.post(path, '读新版')).json()
    assert.deepEqual(second.messages[1].citations, first.messages[1].citations)
    assert.deepEqual(second.messages[3].citations, [
      { url: newPdf, status: 'read', pages: [2] },
      { url: oldPdf, status: 'read', pages: [1, 4], earlier: true },
    ])
    assert.deepEqual(second.sources.map(({ url, pages, aliases }: any) => [url, pages, aliases]), [
      [oldPdf, [1, 4], undefined], [newPdf, [2], undefined],
    ])

    const followUp = await (await server.post(path, '比较两版')).json()
    assert.equal(followUp.tools.length, 2)
    assert.deepEqual(followUp.messages[1].citations, first.messages[1].citations)
    assert.deepEqual(followUp.messages[3].citations, second.messages[3].citations)
    assert.deepEqual(followUp.messages[5].citations, [
      { url: oldPdf, status: 'read', pages: [1, 4], earlier: true },
      { url: newPdf, status: 'read', pages: [2], earlier: true },
    ])
  } finally {
    await server.close()
  }
})

test('长度截断的回答在页面数据中带 truncated，正常回答不带', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const server = await start(directory, { async complete({ messages }) {
    return messages.at(-1)?.content === '长回答'
      ? { content: '只写了一半 [WebAIM](https://webaim.org/tech', finishReason: 'length' }
      : { content: '完整回答', finishReason: 'stop' }
  } })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${id}/messages`
    const cut = (await (await server.post(path, '长回答')).json()).messages.at(-1)
    assert.equal(cut.truncated, true)
    assert.equal(cut.content, '只写了一半 [WebAIM](https://webaim.org/tech')
    const view = await (await server.post(path, '短回答')).json()
    assert.equal(view.messages[1].truncated, true)
    assert.equal('truncated' in view.messages[3], false)
  } finally {
    await server.close()
  }
})

test('会话写入持有文件锁，与外部加锁的进程互斥', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const server = await start(directory, { async complete() {
    started.resolve()
    await release.promise
    return { content: '完成' }
  } })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${id}/messages`
    const pending = server.post(path, '第一个问题')
    await started.promise
    // While a turn is running, the record is locked: the CLI cannot take the same lock.
    assert.throws(() => lockSessionRecord(directory, id), /已被锁定/)
    release.resolve()
    assert.equal((await pending).status, 200)
    // Once the turn ends, the lock is released again.
    const unlock = lockSessionRecord(directory, id)
    const busy = await server.post(path, '第二个问题')
    assert.equal(busy.status, 409)
    assert.equal((await busy.json()).code, 'session_locked')
    unlock()
    assert.equal((await server.post(path, '第二个问题')).status, 200)
  } finally {
    release.resolve()
    await server.close()
  }
})

test('流式回答向前端转发文本增量，结果事件替换草稿', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const server = await start(directory, { async complete({ messages, onDelta }) {
    if (messages.at(-1)?.content === '流式问题') {
      onDelta?.('增量一')
      onDelta?.('增量二')
      return { content: '增量一增量二的完整回答' }
    }
    return { content: '普通回答' }
  } })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${id}/messages/stream`
    const events: Array<{ type: string; text?: string; messages?: Array<{ content: string }> }> = []
    const response = await fetch(server.origin + path, {
      method: 'POST',
      headers: { Cookie: server.cookie, Origin: server.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '流式问题' }),
    })
    const text = await response.text()
    for (const line of text.split('\n')) if (line.trim()) events.push(JSON.parse(line))
    const textEvents = events.filter(event => event.type === 'text')
    assert.deepEqual(textEvents.map(event => event.text), ['增量一', '增量二'])
    const final = events.findLast(event => event.type === 'result')
    assert.equal(final?.messages?.at(-1)?.content, '增量一增量二的完整回答')
  } finally {
    await server.close()
  }
})

test('导出会话为 Markdown，含对话、失败占位与已读来源', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const server = await start(directory, { async complete({ messages }) {
    if (messages.at(-1)?.content === '会失败') throw new Error('模型故障')
    return { content: '引用 [示例](https://example.com/a) 普通回答' }
  } })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${id}`
    await server.post(path + '/messages', '第一个问题')
    const failure = await server.post(path + '/messages', '会失败')
    assert.equal(failure.status, 502)
    const exported = await server.get(path + '/export')
    assert.equal(exported.status, 200)
    assert.match(exported.headers.get('content-disposition') ?? '', new RegExp(id))
    const markdown = await exported.text()
    assert.match(markdown, /^# /)
    assert.match(markdown, /## 你/)
    assert.match(markdown, /## 研究助手/)
    assert.match(markdown, /普通回答/)
    assert.match(markdown, /> 本轮没有完成/)
    assert.doesNotMatch(markdown, /模型故障/)
    // The link was never read, so the export keeps it as plain text with a verification note — no clickable citation.
    assert.match(markdown, /示例（出处未核实）/)
    assert.doesNotMatch(markdown, /\[示例\]\(https:\/\/example\.com\/a\)/)
    // No pages were actually read in this fixture, so the source list stays absent.
    assert.doesNotMatch(markdown, /## 已读来源/)
    assert.equal((await server.get(path + '/export')).status, 200)
  } finally {
    await server.close()
  }
})

test('重命名会话写入侧车文件，列表和视图使用新标题', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const server = await start(directory, { async complete() { return { content: '回答' } } })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${id}`
    await server.post(path + '/messages', '原始问题')
    const rename = await server.post(path + '/rename', '我的自定义标题')
    assert.equal(rename.status, 200)
    assert.equal((await rename.json()).title, '我的自定义标题')
    const view = await (await server.get(path)).json()
    assert.equal(view.title, '我的自定义标题')
    const list = await (await server.get(sessionsPath)).json()
    assert.equal(list[0].title, '我的自定义标题')
    assert.equal((await server.post(path + '/rename', '   ')).status, 400)
    assert.equal((await server.post(path + '/rename', 'x'.repeat(80))).status, 400)
    const trimmed = await server.post(path + '/rename', '  恰好六十个字符之内  ')
    assert.equal((await trimmed.json()).title, '恰好六十个字符之内')
    // A cross-user rename attempt must not leak existence.
    const other = await fetch(server.origin + `${sessionsPath}/${id}/rename`, {
      method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '越权标题' }),
    })
    assert.equal(other.status, 401)
  } finally {
    await server.close()
  }
})

test('标题写入失败时不报成功，服务继续处理；删除会话连带清理 title.txt', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const server = await start(directory, { async complete() { return { content: '回答' } } })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${id}`
    await server.post(path + '/messages', '问题')
    // A directory where title.txt should go makes the sidecar write fail (ENOTDIR).
    await mkdir(join(directory, id, 'title.txt'))
    const failed = await server.post(path + '/rename', '新标题')
    assert.equal(failed.status, 500)
    assert.match((await failed.json()).error, /标题保存失败/)
    // The server stays alive and keeps serving this session.
    assert.equal((await server.post(path + '/messages', '后续问题')).status, 200)
    // Remove the blocker, rename now succeeds, and deletion cleans both record and title.txt.
    await rm(join(directory, id, 'title.txt'), { recursive: true })
    assert.equal((await server.post(path + '/rename', '新标题')).status, 200)
    assert.equal(await readFile(join(directory, id, 'title.txt'), 'utf8'), '新标题\n')
    assert.equal((await server.post(path + '/messages', '再问')).status, 200)
    const deleted = await fetch(server.origin + path, { method: 'DELETE', headers: { Origin: server.origin, Cookie: server.cookie } })
    assert.equal(deleted.status, 200)
    await assert.rejects(readFile(join(directory, id, 'session.jsonl')), /ENOENT/)
    await assert.rejects(readFile(join(directory, id, 'title.txt')), /ENOENT/)
    assert.equal((await server.get(path)).status, 404)
  } finally {
    await server.close()
  }
})

test('外部持锁且日志有未结束轮次时发送与删除被拒，日志保持原样', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const server = await start(directory, { async complete() { return { content: '回答' } } })
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const path = `${sessionsPath}/${id}`
    await server.post(path + '/messages', '第一问')
    // An external process (the CLI) holds the lock while the log ends mid-turn.
    const log = join(directory, id, 'session.jsonl')
    const before = (await readFile(log, 'utf8')).split('\n').filter(line => line.trim())
    // Append a dangling turn with a sequence number consistent with its line position.
    const dangling = JSON.stringify({ seq: before.length + 1, time: new Date().toISOString(), payload: { type: 'turn/start', turnId: 'dangling', input: '悬空轮' } })
    await writeFile(log, [...before, dangling].join('\n') + '\n')
    const withDangling = [...before, dangling].join('\n') + '\n'
    const unlock = lockSessionRecord(directory, id)
    try {
      const send = await server.post(path + '/messages', '继续问')
      assert.equal(send.status, 409)
      assert.equal((await send.json()).code, 'session_locked')
      const del = await fetch(server.origin + path, { method: 'DELETE', headers: { Origin: server.origin, Cookie: server.cookie } })
      assert.equal(del.status, 409)
      assert.equal((await del.json()).code, 'session_locked')
      // Nothing was repaired or appended while the lock was held elsewhere.
      assert.equal(await readFile(log, 'utf8'), withDangling)
    } finally {
      unlock()
    }
    // Released: the dangling turn is repaired on the next write, and the turn completes.
    const resumed = await server.post(path + '/messages', '恢复后的问题')
    assert.equal(resumed.status, 200)
    const view = await resumed.json()
    assert.equal(view.messages.at(-1).content, '回答')
  } finally {
    await server.close()
  }
})

test('导出与网页引用核验一致：已读保留链接与页码，未核实只留文字', { timeout: 5000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  const pdfUrl = 'https://example.com/guide.pdf'
  const pageUrl = 'https://example.com/page'
  const webOptions = {
    apiKey: 'fixture',
    readPage: async (url: string) => ({
      url, status: url.endsWith('/robots.txt') ? 404 : 200,
      contentType: url === pdfUrl ? 'application/pdf' : 'text/html',
      text: url === pageUrl ? '<title>网页</title><p>正文。</p>' : '',
      ...(url === pdfUrl ? { pdf: Buffer.from('fixture') } : {}),
    }),
    readPdf: async () => [{ page: 2, text: 'PDF 正文。' }],
  } as WebPluginOptions
  const server = await start(directory, { async complete({ messages }) {
    const last = messages.at(-1)
    if (last?.role === 'user') {
      return { toolCalls: [
        { id: 'fetch-pdf', name: 'web_fetch', arguments: { url: pdfUrl } },
        { id: 'fetch-page', name: 'web_fetch', arguments: { url: pageUrl } },
      ] }
    }
    if (last?.role === 'tool') return { content: `已读 [PDF](${pdfUrl}#page=9)（错误页码），再引 [网页](${pageUrl}) 和 [未读](https://example.com/never-read)。` }
    return { content: 'ok' }
  } }, webOptions)
  try {
    const { id } = await (await server.post(sessionsPath)).json()
    const request = `${sessionsPath}/${id}/messages`
    await server.post(request, '读资料')
    const view = await (await server.get(`${sessionsPath}/${id}`)).json()
    const answer = view.messages.find((message: { role: string }) => message.role === 'assistant')
    // Web-side verification: page 9 was never in the fetched pages, so it is flagged, not linked.
    const badPage = resolveCitation('https://example.com/guide.pdf#page=9', 'PDF', answer.citations)
    assert.equal(badPage.note, '页码未核实')
    assert.equal(badPage.href, undefined)
    const unread = resolveCitation('https://example.com/never-read', '未读', answer.citations)
    assert.equal(unread.note, '出处未核实')
    assert.equal(unread.href, undefined)
    const goodPage = resolveCitation(pdfUrl, 'PDF', answer.citations)
    assert.equal(goodPage.note, undefined)
    // Export must agree with the page.
    const markdown = await (await server.get(`${sessionsPath}/${id}/export`)).text()
    assert.doesNotMatch(markdown, /\[PDF.*页码未核实.*\]\(/)
    assert.match(markdown, /PDF（页码未核实）/)
    assert.match(markdown, /未读（出处未核实）/)
    assert.doesNotMatch(markdown, /\[未读\]\(/)
  } finally {
    await server.close()
  }
})
