import assert from 'node:assert/strict'
import test from 'node:test'
import { quoteMatchesIn } from '../src/web/quote.ts'

test('quoteMatchesIn 容忍省略号拼接、漏字和全角标点，拒绝改写', () => {
  const src = '全国居民人均可支配收入41314元，比上年名义增长5.3%。城镇居民54188元。'
  // 省略号拼接非连续片段
  assert.equal(quoteMatchesIn(src, '全国居民人均可支配收入41314元……城镇居民54188元'), true)
  // 漏「名义」二字（子序列）
  assert.equal(quoteMatchesIn(src, '比上年增长5.3%'), true)
  // 改写「增长→降低」必须失败
  assert.equal(quoteMatchesIn(src, '比上年降低5.3%'), false)
})

test('quoteMatchesIn 对全角/弯引号一致', () => {
  const src = '标志着中国空间站“T”字基本构型组装完成。'
  assert.equal(quoteMatchesIn(src, "标志着中国空间站'T'字基本构型组装完成"), true)
})
