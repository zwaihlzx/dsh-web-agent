import assert from 'node:assert/strict'
import test from 'node:test'
import { createWebTools } from '../src/web/tools.ts'
import type { PageResponse } from '../src/web/http.ts'

function makeReadPage() {
  const calls: string[] = []
  const readPage = async (url: string): Promise<PageResponse> => {
    calls.push(url)
    const u = new URL(url)
    if (u.hostname === 'a.example.com' && u.pathname === '/robots.txt') return { url, status: 503, contentType: 'text/plain', text: '' }
    if (u.hostname === 'b.example.com' && u.pathname === '/robots.txt') return { url, status: 404, contentType: 'text/plain', text: '' }
    return { url, status: 200, contentType: 'text/html', text: '<title>正文</title><p>可读正文</p>' }
  }
  return { calls, readPage }
}

const ctx = () => ({ signal: new AbortController().signal })

test('dedupeUnavailable：A 首次 robots 503 失败，第二次 A 短路不扣额度，B 仍可读', async () => {
  const { calls, readPage } = makeReadPage()
  let reads = 0
  const [, fetchTool] = createWebTools({ apiKey: 'fixture', readPage, dedupeUnavailable: true, onAttempt: (kind) => { if (kind === 'read') reads++ } })

  await assert.rejects(fetchTool.execute({ url: 'https://a.example.com/x' }, ctx()), (e: Error) => (e as { code?: string }).code === 'site_rules_unavailable')
  assert.equal(reads, 1)

  const before = calls.length
  await assert.rejects(fetchTool.execute({ url: 'https://a.example.com/x' }, ctx()), (e: Error) =>
    (e as { code?: string }).code === 'site_rules_unavailable' && /换用其他来源/.test(e.message))
  assert.equal(calls.length, before, '第二次 A 不应发网络请求')
  assert.equal(reads, 1, '第二次 A 不应扣读取额度')

  const result = JSON.parse(await fetchTool.execute({ url: 'https://b.example.com/y' }, ctx()))
  assert.equal(result.title, '正文')
  assert.equal(reads, 2)
})

test('新实例不继承 unavailable，仍可重试 A', async () => {
  const { calls, readPage } = makeReadPage()
  const [, first] = createWebTools({ apiKey: 'fixture', readPage, dedupeUnavailable: true })
  await assert.rejects(first.execute({ url: 'https://a.example.com/x' }, ctx()), (e: Error) => (e as { code?: string }).code === 'site_rules_unavailable')
  const before = calls.length

  const [, second] = createWebTools({ apiKey: 'fixture', readPage, dedupeUnavailable: true })
  await assert.rejects(second.execute({ url: 'https://a.example.com/x' }, ctx()), (e: Error) => (e as { code?: string }).code === 'site_rules_unavailable')
  assert.ok(calls.length > before, '第二个实例应重新请求 A 的 robots.txt')
})

test('未开启 dedupeUnavailable 时，普通模式重复读 A 仍再次请求', async () => {
  const { calls, readPage } = makeReadPage()
  const [, fetchTool] = createWebTools({ apiKey: 'fixture', readPage })
  await assert.rejects(fetchTool.execute({ url: 'https://a.example.com/x' }, ctx()), (e: Error) => (e as { code?: string }).code === 'site_rules_unavailable')
  const before = calls.length
  await assert.rejects(fetchTool.execute({ url: 'https://a.example.com/x' }, ctx()), (e: Error) => (e as { code?: string }).code === 'site_rules_unavailable')
  assert.ok(calls.length > before, '普通模式应再次请求 A 的 robots')
})

test('A 跳转到 B 后 robots 503：记录原始 A，第二次请求 A 短路', async () => {
  const calls: string[] = []
  const readPage = async (url: string): Promise<PageResponse> => {
    calls.push(url)
    const u = new URL(url)
    if (u.hostname === 'a.example.com' && u.pathname === '/robots.txt') return { url, status: 404, contentType: 'text/plain', text: '' }
    if (u.hostname === 'a.example.com' && u.pathname === '/x') return { url: 'https://b.example.com/y', status: 302, contentType: '', text: '' }
    if (u.hostname === 'b.example.com' && u.pathname === '/robots.txt') return { url, status: 503, contentType: 'text/plain', text: '' }
    return { url, status: 200, contentType: 'text/html', text: '<title>正文</title><p>可读正文</p>' }
  }
  let reads = 0
  const [, fetchTool] = createWebTools({ apiKey: 'fixture', readPage, dedupeUnavailable: true, onAttempt: (kind) => { if (kind === 'read') reads++ } })
  await assert.rejects(fetchTool.execute({ url: 'https://a.example.com/x' }, ctx()), (e: Error) => (e as { code?: string }).code === 'site_rules_unavailable')
  assert.equal(reads, 1)
  const before = calls.length
  await assert.rejects(fetchTool.execute({ url: 'https://a.example.com/x' }, ctx()), (e: Error) => (e as { code?: string }).code === 'site_rules_unavailable' && /换用其他来源/.test(e.message))
  assert.equal(calls.length, before, '第二次 A 不应发网络请求')
  assert.equal(reads, 1, '第二次 A 不应扣读取额度')
})

test('robots 自身跳转超限：记录原始 A，第二次请求 A 短路', async () => {
  const calls: string[] = []
  const nextRobots: Record<string, string> = {
    '/robots.txt': '/robots1.txt', '/robots1.txt': '/robots2.txt', '/robots2.txt': '/robots3.txt', '/robots3.txt': '/robots4.txt',
  }
  const readPage = async (url: string): Promise<PageResponse> => {
    calls.push(url)
    const u = new URL(url)
    if (u.hostname === 'a.example.com' && nextRobots[u.pathname]) {
      return { url: `https://a.example.com${nextRobots[u.pathname]}`, status: 302, contentType: '', text: '' }
    }
    return { url, status: 200, contentType: 'text/html', text: '<title>正文</title><p>可读正文</p>' }
  }
  let reads = 0
  const [, fetchTool] = createWebTools({ apiKey: 'fixture', readPage, dedupeUnavailable: true, onAttempt: (kind) => { if (kind === 'read') reads++ } })
  await assert.rejects(fetchTool.execute({ url: 'https://a.example.com/x' }, ctx()), (e: Error) =>
    (e as { code?: string }).code === 'site_rules_unavailable' && /跳转超过/.test(e.message))
  assert.equal(reads, 1)
  const before = calls.length
  await assert.rejects(fetchTool.execute({ url: 'https://a.example.com/x' }, ctx()), (e: Error) => (e as { code?: string }).code === 'site_rules_unavailable' && /换用其他来源/.test(e.message))
  assert.equal(calls.length, before, '第二次 A 不应发网络请求')
  assert.equal(reads, 1, '第二次 A 不应扣读取额度')
})
