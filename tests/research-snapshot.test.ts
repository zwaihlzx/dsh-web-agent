import assert from 'node:assert/strict'
import test from 'node:test'
import { hashText, splitFragments, snapshotFromRaw } from '../src/research/snapshot.ts'

test('hashText 稳定且区分内容', () => {
  assert.equal(hashText('同一段正文'), hashText('同一段正文'))
  assert.notEqual(hashText('正文甲'), hashText('正文乙'))
  assert.match(hashText('x'), /^[0-9a-f]{64}$/)
})

test('splitFragments 按空行切段并从 1 编号', () => {
  assert.deepEqual(splitFragments('第一段\n\n第二段\n\n第三段').map(f => f.index), [1, 2, 3])
  assert.equal(splitFragments('第一段\n\n第二段')[1].text, '第二段')
})

test('snapshotFromRaw 对 HTML 与 PDF 分别编号并计算哈希', () => {
  const html = snapshotFromRaw({ url: 'https://a.example/x', title: 'T', text: '甲\n\n乙', truncated: false }, 's1')
  assert.equal(html.kind, 'html')
  assert.deepEqual(html.fragments.map(f => f.index), [1, 2])
  const pdf = snapshotFromRaw({ url: 'https://a.example/y.pdf', title: 'P', text: '', truncated: false, pdf: { pages: [{ page: 1, text: '一' }, { page: 2, text: '二' }] } }, 's2')
  assert.equal(pdf.kind, 'pdf')
  assert.deepEqual(pdf.fragments.map(f => f.index), [1, 2])
  assert.match(pdf.contentHash, /^[0-9a-f]{64}$/)
})
