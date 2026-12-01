import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

test('评测汇总兼容旧数组，并展示新运行的元数据、分段耗时和引文状态', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-eval-summary-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const report = fileURLToPath(new URL('../evals/summarize.mjs', import.meta.url))
  const result = join(directory, 'run.json')
  const summarize = () => execFileSync(process.execPath, [report, result], { encoding: 'utf8' })
  writeFileSync(result, JSON.stringify([{ id: 1, ms: 4000, answer: '正常' }]))
  assert.match(summarize(), /中位耗时：4\.0s；P90：4\.0s/)
  writeFileSync(`${result}.meta.json`, JSON.stringify({
    model: 'fixture-model', commit: '58b4cb6123456789', trackedChanges: true, questionSet: { name: 'questions.json' },
  }))
  writeFileSync(result, JSON.stringify([{
    id: 1, ms: 4000, answer: '正常', timing: { modelMs: 2000, searchMs: 1000, readMs: 500 },
    quoteChecks: [{ status: 'matched' }, { status: 'not_found' }],
  }]))
  const output = summarize()
  assert.match(output, /fixture-model · 58b4cb612345（有未提交改动） · questions\.json/)
  assert.match(output, /模型 2\.0s；搜索 1\.0s；读取 0\.5s/)
  assert.match(output, /原文定位：匹配 1；缺少引文 0；找不到引文 1/)
})
