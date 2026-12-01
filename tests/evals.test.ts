import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { completionStatus } from '../evals/status.mjs'

const read = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../evals/${name}`, import.meta.url)), 'utf8'))

test('评测题与基线判定使用同一组题号', () => {
  const questions = read('questions.json') as { id: number; question: string }[]
  assert.equal(questions.length, 20)
  assert.equal(new Set(questions.map(item => item.id)).size, questions.length)
  assert.ok(questions.every(item => typeof item.question === 'string' && item.question.trim()))
  const baseline = read('baseline-2026-12-01.json') as { verdicts: Record<string, string> }
  assert.deepEqual(Object.keys(baseline.verdicts).map(Number).sort((a, b) => a - b), questions.map(item => item.id))
  assert.ok(Object.values(baseline.verdicts).every(verdict => ['correct', 'partial', 'wrong', 'unfinished', 'unjudged'].includes(verdict)))
})

test('评测区分程序返回和有效完成', () => {
  assert.deepEqual(
    completionStatus({ answer: '正常回答。', error: null, truncated: false }),
    { reported: true, valid: true, invalidReason: null, cleanedEmpty: false, markupLeak: false, placeholder: false, truncated: false },
  )
  assert.equal(completionStatus({ answer: '<｜DSML｜ calls>web_fetch</｜DSML｜ calls>', error: null, truncated: false }).invalidReason, 'markup_leak')
  assert.equal(completionStatus({ answer: '(模型未返回文本)', error: null, truncated: false }).invalidReason, 'placeholder')
  assert.equal(completionStatus({ answer: '(模型只返回了工具调用，未给出最终回答)', error: null, truncated: false }).invalidReason, 'placeholder')
  assert.equal(completionStatus({ answer: '被截断的回答', error: null, truncated: true }).invalidReason, 'truncated')
  assert.deepEqual(
    completionStatus({ answer: '', error: '评测超时', truncated: false }),
    { reported: false, valid: false, invalidReason: 'error', cleanedEmpty: true, markupLeak: false, placeholder: false, truncated: false },
  )
  assert.equal(completionStatus({ answer: '   ', error: null, truncated: false }).invalidReason, 'empty')
})
