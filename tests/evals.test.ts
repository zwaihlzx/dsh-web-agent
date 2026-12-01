import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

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
