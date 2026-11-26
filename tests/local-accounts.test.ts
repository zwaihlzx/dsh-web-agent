import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { addAccount, disableAccount, resetAccount } from '../src/local-accounts.ts'
import { createLocalServer } from '../src/local-server.ts'

test('重置和停用账号撤销现有登录，暂停问答并保留会话', { timeout: 8000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-account-maintenance-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const directory = join(home, '.dsh-web-agent', 'browser-sessions')
  const command = (name: string) => execFileSync('npm', ['run', name, '--', 'classmate'], {
    env: { ...process.env, HOME: home }, encoding: 'utf8',
  })
  const initialPassword = command('user:add').match(/初始密码：([A-Za-z0-9_-]{32})/)?.[1]
  assert(initialPassword)
  const ownerPassword = addAccount(directory, 'owner')
  assert.throws(() => resetAccount(directory, 'unknown'), /不存在/)
  assert.throws(() => disableAccount(directory, 'unknown'), /不存在/)
  const entered = Promise.withResolvers<void>()
  const server = createLocalServer({
    llm: { async complete({ messages, signal }) {
      if (messages.at(-1)?.content !== '等待停用') return { content: '历史回答' }
      entered.resolve()
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    } },
    webOptions: { apiKey: 'fixture' },
  }, directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const request = (path: string, cookie = '', method = 'GET', body?: unknown) => fetch(origin + path, {
    method, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const login = (username: string, password: string) => request('/api/auth/login', '', 'POST', { username, password })
  const cookieFor = async (username: string, password: string) => {
    const response = await login(username, password)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { username })
    return response.headers.get('set-cookie')!.split(';')[0]
  }
  try {
    const first = await cookieFor('classmate', initialPassword)
    const second = await cookieFor('classmate', initialPassword)
    const owner = await cookieFor('owner', ownerPassword)
    const { id } = await (await request('/api/sessions', first, 'POST')).json()
    const record = `/api/sessions/${id}`
    const saved = await request(record + '/messages', first, 'POST', { content: '保留这一轮' })
    assert.equal(saved.status, 200)
    assert.match(await saved.text(), /历史回答/)

    const changedPassword = command('user:reset').match(/新密码：([A-Za-z0-9_-]{32})/)?.[1]
    assert(changedPassword && initialPassword !== changedPassword)
    const accountFile = join(directory + '-accounts', 'classmate.json')
    assert.equal(statSync(accountFile).mode & 0o777, 0o600)
    assert.equal((await request(record, first)).status, 401)
    assert.equal((await request('/api/auth/me', second)).status, 401)
    assert.equal((await login('classmate', initialPassword)).status, 401)
    assert.equal((await request('/api/auth/me', owner)).status, 200)

    const renewed = await cookieFor('classmate', changedPassword)
    assert.match(await (await request(record, renewed)).text(), /历史回答/)
    const pending = request(record + '/messages', renewed, 'POST', { content: '等待停用' })
    await entered.promise
    assert.match(command('user:disable'), /已停用/)
    assert.equal((await (await pending).json()).code, 'turn_cancelled')
    assert.equal((await request(record, renewed)).status, 401)
    assert.equal((await login('classmate', changedPassword)).status, 401)

    const restored = await cookieFor('classmate', resetAccount(directory, 'classmate'))
    assert.match(await (await request(record, restored)).text(), /历史回答/)
    assert.equal((await request('/api/auth/me', renewed)).status, 401)
  } finally {
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  }
})
