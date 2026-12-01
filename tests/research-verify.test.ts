import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyClaim } from '../src/research/verify.ts'
import type { SourceSnapshot } from '../src/research/types.ts'

const snap = (id: string, fragments: { index: number; text: string }[]): SourceSnapshot =>
  ({ id, url: `https://a/${id}`, title: id, kind: 'html', fetchedAt: '', contentHash: 'h', truncated: false, fragments })

test('引文在指定片段逐字命中则 matched，并填入原文 URL', () => {
  const claim = { id: 'c1', statement: '结论', citations: [{ sourceId: 's1', location: 2, quote: '居民收入增长' }] }
  const result = verifyClaim(claim, new Map([['s1', snap('s1', [{ index: 1, text: '无关' }, { index: 2, text: '全国居民收入增长 5.3%' }])]]))
  assert.equal(result.citations[0].status, 'matched')
  assert.equal(result.citations[0].url, 'https://a/s1')
})

test('找不到引文、位置越界、来源缺失分别标注原因', () => {
  const s1 = snap('s1', [{ index: 1, text: '居民收入下降' }])
  const bySource = new Map([['s1', s1]])
  assert.equal(verifyClaim({ id: 'c', statement: 'x', citations: [{ sourceId: 's1', location: 1, quote: '收入增长' }] }, bySource).citations[0].status, 'not_found')
  assert.equal(verifyClaim({ id: 'c', statement: 'x', citations: [{ sourceId: 's1', location: 9, quote: '收入' }] }, bySource).citations[0].status, 'no_location')
  assert.equal(verifyClaim({ id: 'c', statement: 'x', citations: [{ sourceId: 'missing', location: 1, quote: '收入' }] }, bySource).citations[0].status, 'unknown_source')
})
