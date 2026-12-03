import assert from 'node:assert/strict'
import test from 'node:test'
import { strictQuoteMatchesIn } from '../src/web/quote.ts'

test('严格引文允许显式省略，拒绝漏字和改写', () => {
  const src = '全国居民人均可支配收入41314元，比上年名义增长5.3%。城镇居民54188元。'
  assert.equal(strictQuoteMatchesIn(src, '全国居民人均可支配收入41314元……城镇居民54188元'), true)
  assert.equal(strictQuoteMatchesIn(src, '比上年……增长5.3%'), true)
  assert.equal(strictQuoteMatchesIn(src, '比上年增长5.3%'), false)
  assert.equal(strictQuoteMatchesIn(src, '比上年降低5.3%'), false)
})

test('严格引文匹配统一全角字符和弯引号', () => {
  const src = '标志着中国空间站“T”字基本构型组装完成。'
  assert.equal(strictQuoteMatchesIn(src, '标志着中国空间站"T"字基本构型组装完成'), true)
})

test('严格引文容忍单位符号旁的空白差异，如 3 σ 与 3σ', () => {
  const src = 'the period change to be −33.0 ± 1.0 (3 σ ) min.'
  assert.equal(strictQuoteMatchesIn(src, 'to be −33.0 ± 1.0 (3σ) min.'), true)
})
