import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolExecutionError } from '../src/core/tools/execution-error.ts'
import { submitClaimTool } from '../src/research/claims-tool.ts'
import { verifyClaim } from '../src/research/verify.ts'
import type { EvidenceClaim, SourceSnapshot } from '../src/research/types.ts'

const snap = (id: string, text: string): SourceSnapshot =>
  ({ id, url: `https://a/${id}`, title: id, kind: 'html', fetchedAt: '', contentHash: 'h', fragments: [{ index: 1, text }] })

test('derived 结论必须带 reasoning，校验通过后原样保留', async () => {
  const collected: { statement: string; citations: unknown[]; basis: string; reasoning?: string }[] = []
  const snapshots = new Map([['s1', snap('s1', '32 minutes and 33.0 minutes')]])
  const tool = submitClaimTool(snapshots, claim => collected.push(claim as never))
  await tool.execute({
    statement: '两次测量相容',
    basis: 'derived',
    reasoning: 'NASA: 32 ± 2 分钟；Nature: 33.0 ± 1.0 分钟（3σ）。区间 [31, 34] 与 [32, 34] 相交，故相容。',
    citations: [{ sourceId: 's1', location: 1, quote: '32 minutes and 33.0 minutes' }],
  }, { signal: new AbortController().signal })
  assert.equal(collected.length, 1)
  assert.equal(collected[0].basis, 'derived')
  assert.match(collected[0].reasoning ?? '', /32 ± 2/)
})

test('derived 缺 reasoning 报 invalid_claim', async () => {
  const snapshots = new Map([['s1', snap('s1', 'x')]])
  const tool = submitClaimTool(snapshots, () => {})
  await assert.rejects(
    tool.execute({ statement: '推导', basis: 'derived', citations: [{ sourceId: 's1', location: 1, quote: 'x' }] }, { signal: new AbortController().signal }),
    (error: unknown) => error instanceof ToolExecutionError && error.code === 'invalid_claim',
  )
})

test('deficient 结论允许不带引文，但必须写 reasoning', async () => {
  const collected: unknown[] = []
  const tool = submitClaimTool(new Map(), claim => collected.push(claim))
  await tool.execute({ statement: '首航旅客数无法核实', basis: 'deficient', reasoning: '仅搜索摘要：官方通稿只写「近130名」', citations: [] }, { signal: new AbortController().signal })
  const saved = collected[0] as { basis: string; reasoning: string; citations: unknown[] }
  assert.equal(saved.basis, 'deficient')
  assert.equal(saved.citations.length, 0)
  assert.equal(saved.reasoning, '仅搜索摘要：官方通稿只写「近130名」')
})

test('quoted 仍必须带逐字引文；旧数据无 basis 按 quoted 处理', async () => {
  const s1 = snap('s1', '搭载近130名旅客的MU9191航班')
  const verified = verifyClaim({
    id: 'c1', statement: '结论', citations: [{ sourceId: 's1', location: 1, quote: '搭载近130名旅客' }],
  } as never, new Map([['s1', s1]]))
  assert.equal(verified.citations[0].status, 'matched')
  assert.equal(verified.basis, 'quoted')
})

test('DART 区间用原文已标注 3σ 的 ±1 计算，不再乘 3', async () => {
  const facts = [
    { index: 1, text: 'NASA reports 32 minutes with uncertainty plus or minus 2 minutes.' },
    { index: 2, text: 'Nature reports −33.0 ± 1.0 (3σ) min.' },
  ]
  const source: SourceSnapshot = {
    id: 's1', url: 'https://example.com/dart', title: 'DART', kind: 'html', fetchedAt: '', contentHash: '', fragments: facts,
  }
  const claims: EvidenceClaim[] = []
  const tool = submitClaimTool(new Map([[source.id, source]]), claim => claims.push(claim))
  const reply = await tool.execute({
    basis: 'derived', statement: '两区间相容',
    citations: facts.map(fact => ({ sourceId: source.id, location: fact.index, quote: fact.text })),
    intervalComparison: {
      unit: '分钟',
      measurements: [
        { label: 'NASA', center: 32, margin: 2 },
        { label: 'Nature（缩短量）', center: 33, margin: 1, qualifier: '3σ' },
      ],
    },
  }, { signal: new AbortController().signal })
  assert.match(reply, /NASA.*30–34.*Nature.*32–34/)
  assert.match(claims[0].reasoning ?? '', /33 ± 1 分钟（3σ）/)
  assert.doesNotMatch(claims[0].statement, /30–36/)
})
