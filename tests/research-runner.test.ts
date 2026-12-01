import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWebTools } from '../src/web/tools.ts'
import { runResearch } from '../src/research/runner.ts'
import { createLedger } from '../src/research/ledger.ts'
import { submitClaimTool } from '../src/research/claims-tool.ts'
import type { Llm } from '../src/core/index.ts'

test('web_fetch 在截断前通过 onRead 回调完整正文', async () => {
  const seen: { url: string; text: string }[] = []
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture',
    onRead: raw => seen.push({ url: raw.url, text: raw.text }),
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'text/html', text: `<title>T</title><p>${'正文'.repeat(5000)}</p>` },
  })
  await fetchPage.execute({ url: 'https://example.com/long' }, { signal: new AbortController().signal })
  assert.equal(seen.length, 1)
  assert.ok(seen[0].text.length > 6000) // 未被 pageJson 截断
})

test('runResearch 走通检索→快照→落账本并标记 done', async () => {
  const llm: Llm = { async complete({ messages }) {
    const read = messages.filter(m => m.role === 'tool')
    if (!read.length) return { toolCalls: [{ id: 'f', name: 'web_fetch', arguments: { url: 'https://example.com/doc' } }] }
    return { content: '报名截止 5 月 1 日' }
  } }
  const root = await mkdtemp(join(tmpdir(), 'rr-'))
  try {
    const run = await runResearch({ id: 't1', question: '截止日？', searchLimit: 1, readLimit: 2 }, {
      llm, apiKey: 'fixture', root,
      readPage: async url => url.endsWith('/robots.txt')
        ? { url, status: 404, contentType: '', text: '' }
        : { url, status: 200, contentType: 'text/html', text: '<main>报名截止 5 月 1 日</main>' },
    })
    assert.equal(run.status, 'done')
    const snaps = await createLedger(root).loadSnapshots('t1', run.id)
    assert.equal(snaps.length, 1)
    assert.equal(snaps[0].url, 'https://example.com/doc')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('submit_claim 工具把结构化结论收集到回调', async () => {
  const claims: { id: string; statement: string; citations: unknown[] }[] = []
  const tool = submitClaimTool(c => claims.push(c))
  await tool.execute({ statement: '结论', citations: [{ sourceId: 's1', location: 1, quote: '原文' }] }, { signal: new AbortController().signal })
  assert.deepEqual(claims, [{ id: 'c1', statement: '结论', citations: [{ sourceId: 's1', location: 1, quote: '原文' }] }])
})

test('allowHosts 白名单在读取前拒绝名单外主机', async () => {
  const [, fetchPage] = createWebTools({ apiKey: 'fixture', allowHosts: ['example.com'], readPage: async url => ({ url, status: 200, contentType: 'text/html', text: '<main>x</main>' }) })
  await assert.rejects(fetchPage.execute({ url: 'https://other.example/doc' }, { signal: new AbortController().signal }), /白名单/)
})

test('allowHosts 白名单在跳转后同样拒绝名单外目标', async () => {
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture', allowHosts: ['example.com'],
    readPage: async (url) => {
      if (url === 'https://example.com/doc') return { url: 'https://evil.example/x', status: 302, contentType: '', text: '' }
      return { url, status: 200, contentType: 'text/html', text: '<main>x</main>' }
    },
  })
  await assert.rejects(fetchPage.execute({ url: 'https://example.com/doc' }, { signal: new AbortController().signal }), /白名单/)
})
