import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const path = process.argv[2]
assert.ok(path, '用法：node evals/research-fixed/check-dart.mjs <DART 简报 report.md>')
const report = readFileSync(path, 'utf8')
const derivation = report.split('\n').filter(line => line.trimStart().startsWith('推导：')).join('\n')
assert.match(derivation, /30(?:\.0+)?\s*[–—~-]\s*34(?:\.0+)?/u, '推导应给出 NASA 的缩短量区间 30–34 分钟')
assert.match(derivation, /32(?:\.0+)?\s*[–—~-]\s*34(?:\.0+)?/u, '推导应给出 Nature 的缩短量区间 32–34 分钟')
assert.doesNotMatch(derivation, /30(?:\.0+)?\s*[–—~-]\s*36(?:\.0+)?/u, '所报 ±1 已注明为 3σ，不再乘以 3')
console.log('DART 区间断言通过')
