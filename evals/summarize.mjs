#!/usr/bin/env node
// 汇总 evals/run.mjs 的结果；可选合并人工判定。
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const defaultFile = join(here, 'results', 'last.json')

function usage() {
  console.log(`用法：
  npm run eval:summarize
  npm run eval:summarize -- evals/results/run.json
  npm run eval:summarize -- evals/results/run.json --scorecard evals/scorecards/run.json

判定文件格式：{ "verdicts": { "1": "correct", "6": "partial" } }
可选值：correct、partial、wrong、unfinished、unjudged。`)
}

let file = defaultFile
let scorecardFile = null
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--help' || args[i] === '-h') { usage(); process.exit(0) }
  else if (args[i] === '--scorecard' && args[i + 1]) { scorecardFile = resolve(args[++i]) }
  else if (!args[i].startsWith('--')) file = resolve(args[i])
  else throw new Error(`未知参数：${args[i]}（--help 查看用法）`)
}

const rows = JSON.parse(readFileSync(file, 'utf8'))
if (!Array.isArray(rows) || !rows.length) throw new Error(`${file} 中没有结果`)
const linkRe = /\[[^\]]+\]\((https?:\/\/[^)\s]+)\)/g

function linksOf(answer) {
  return [...String(answer ?? '').matchAll(linkRe)]
}

function median(values) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const summary = { ok: 0, empty: 0, error: 0, noRead: 0, noLink: 0, noSearch: 0, searches: 0, readOk: 0, reads: 0, labeled: 0 }
for (const [index, row] of rows.entries()) {
  const label = String(row.id ?? index + 1)
  const searches = row.searches ?? []
  const fetches = row.fetches ?? []
  const readOk = fetches.filter(item => item.ok === true).length
  const readFail = fetches.filter(item => item.ok === false).length
  const readPending = fetches.length - readOk - readFail
  const links = linksOf(row.answer)
  const status = row.error ? 'ERR' : row.answer ? 'OK' : 'EMPTY'
  const summaryLabel = row.answer?.includes('仅据搜索摘要') ? 'Y' : '-'
  if (status === 'OK') summary.ok++
  if (status === 'EMPTY') summary.empty++
  if (status === 'ERR') summary.error++
  if (readOk === 0) summary.noRead++
  if (links.length === 0) summary.noLink++
  if (searches.length === 0) summary.noSearch++
  summary.searches += searches.length
  summary.readOk += readOk
  summary.reads += readOk + readFail
  if (summaryLabel === 'Y') summary.labeled++
  const pending = readPending ? `+${readPending}未结束` : ''
  const error = row.error ? ` ERR:${String(row.error).replace(/\s+/g, ' ').slice(0, 60)}` : ''
  console.log(`${label.padStart(2)}. [${status}] 搜索${searches.length} 读${readOk}/${readOk + readFail}${pending} 链接${links.length} 摘要标${summaryLabel} ${String(row.answer ?? '').length}字 ${((row.ms ?? 0) / 1000).toFixed(0)}s${error}`)
  console.log(`    ${String(row.answer ?? '').replace(/\s+/g, ' ').slice(0, 110)}`)
}

console.log(`\n汇总：${summary.ok}/${rows.length} 正常返回；失败 ${summary.error}，空回答 ${summary.empty}`)
console.log(`无成功正文读取：${summary.noRead}；无引用链接：${summary.noLink}；无搜索：${summary.noSearch}`)
console.log(`搜索 ${summary.searches} 次；正文读取成功/尝试 ${summary.readOk}/${summary.reads}；标注「仅据搜索摘要」${summary.labeled} 题`)
console.log(`中位耗时：${(median(rows.map(row => row.ms ?? 0)) / 1000).toFixed(1)}s`)

if (scorecardFile) {
  const scorecard = JSON.parse(readFileSync(scorecardFile, 'utf8'))
  const verdicts = Array.isArray(scorecard) ? Object.fromEntries(scorecard.map(item => [String(item.id), item.verdict])) : scorecard.verdicts ?? {}
  const counts = { correct: 0, partial: 0, wrong: 0, unfinished: 0, unjudged: 0 }
  const unknown = []
  for (const [index, row] of rows.entries()) {
    const verdict = verdicts[String(row.id ?? index + 1)] ?? 'unjudged'
    if (Object.hasOwn(counts, verdict)) counts[verdict]++
    else unknown.push(`${row.id ?? index + 1}:${verdict}`)
  }
  console.log(`\n判定：答对 ${counts.correct}，部分正确 ${counts.partial}，答错 ${counts.wrong}，未完成 ${counts.unfinished}，未判定 ${counts.unjudged}`)
  if (Object.values(verdicts).some(verdict => verdict === 'unjudged')) console.log(`提醒：判定文件中仍有未判定项。`)
  if (unknown.length) console.log(`未知判定值：${unknown.join('、')}`)
}
