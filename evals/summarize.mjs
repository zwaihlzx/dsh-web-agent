#!/usr/bin/env node
// 汇总 evals/run.mjs 的结果；可选合并人工判定。
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { completionStatus } from './status.mjs'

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
const metadataFile = `${file}.meta.json`
if (existsSync(metadataFile)) {
  const metadata = JSON.parse(readFileSync(metadataFile, 'utf8'))
  console.log(`运行：${metadata.model} · ${metadata.commit?.slice(0, 12) ?? '无提交信息'}${metadata.trackedChanges ? '（有未提交改动）' : ''} · ${metadata.questionSet?.name ?? '未知题集'}`)
}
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

const summary = {
  ok: 0, returned: 0, invalid: 0, empty: 0, error: 0, noRead: 0, noLink: 0, noSearch: 0, searches: 0, readOk: 0, reads: 0, labeled: 0,
  audited: 0, citationRead: 0, citationSnippet: 0, citationUnverified: 0, citationFinalUnlabeled: 0, citationDowngraded: 0,
}
const invalidReasons = {}
const auditLabels = {
  read: '已读',
  snippet: '仅摘要',
  'snippet-unlabeled': '未标注仅摘要',
  error: '读取失败',
  unknown: '出处未核实',
  page_invalid: '页码未核实',
  quote_missing: '缺少原文引文',
  quote_not_found: '原文引文未匹配',
}
const reasonCounts = {}
const problems = []
for (const [index, row] of rows.entries()) {
  const label = String(row.id ?? index + 1)
  const searches = row.searches ?? []
  const fetches = row.fetches ?? []
  const readOk = fetches.filter(item => item.ok === true).length
  const readFail = fetches.filter(item => item.ok === false).length
  const readPending = fetches.length - readOk - readFail
  const links = linksOf(row.answer)
  const audit = Array.isArray(row.citationAudit) ? row.citationAudit : null
  const verified = audit?.filter(item => item.status === 'read' || item.status === 'snippet').length
  const unverified = audit?.filter(item => item.status !== 'read' && item.status !== 'snippet').length
  const completion = typeof row.valid === 'boolean'
    ? {
        reported: row.reported ?? (!row.error && Boolean(String(row.answer ?? '').trim())),
        valid: row.valid,
        invalidReason: row.invalidReason ?? null,
      }
    : completionStatus({ answer: row.answer, error: row.error, truncated: row.truncated === true })
  const status = row.error ? 'ERR' : !completion.reported ? 'EMPTY' : completion.valid ? 'OK' : 'INVALID'
  const summaryLabel = row.answer?.includes('仅据搜索摘要') ? 'Y' : '-'
  if (completion.valid) summary.ok++
  if (completion.reported) summary.returned++
  if (completion.reported && !completion.valid) {
    summary.invalid++
    if (completion.invalidReason) invalidReasons[completion.invalidReason] = (invalidReasons[completion.invalidReason] ?? 0) + 1
  }
  if (status === 'EMPTY') summary.empty++
  if (status === 'ERR') summary.error++
  if (readOk === 0) summary.noRead++
  if (links.length === 0) summary.noLink++
  if (searches.length === 0) summary.noSearch++
  summary.searches += searches.length
  summary.readOk += readOk
  summary.reads += readOk + readFail
  if (summaryLabel === 'Y') summary.labeled++
  if (audit) {
    summary.audited++
    summary.citationRead += audit.filter(item => item.status === 'read').length
    summary.citationSnippet += audit.filter(item => item.status === 'snippet').length
    summary.citationUnverified += unverified
    for (const item of audit) {
      if (item.status !== 'read' && item.status !== 'snippet') problems.push({ id: label, ...item })
    }
  }
  const finalAudit = Array.isArray(row.citationAuditFinal) ? row.citationAuditFinal : null
  if (finalAudit) {
    summary.citationFinalUnlabeled += finalAudit.filter(item => item.status === 'snippet-unlabeled').length
    summary.citationDowngraded += Array.isArray(row.citationDowngrades) ? row.citationDowngrades.length : 0
  }
  for (const item of fetches) {
    if (item.reason) reasonCounts[item.reason] = (reasonCounts[item.reason] ?? 0) + 1
  }
  const pending = readPending ? `+${readPending}未结束` : ''
  const error = row.error ? ` ERR:${String(row.error).replace(/\s+/g, ' ').slice(0, 60)}` : ''
  const invalid = status === 'INVALID' ? ` INVALID:${completion.invalidReason}` : ''
  const citation = audit ? `引用${verified}/${audit.length}` : `链接${links.length}`
  console.log(`${label.padStart(2)}. [${status}] 搜索${searches.length} 读${readOk}/${readOk + readFail}${pending} ${citation} 摘要标${summaryLabel} ${String(row.answer ?? '').length}字 ${((row.ms ?? 0) / 1000).toFixed(0)}s${invalid}${error}`)
  console.log(`    ${String(row.answer ?? '').replace(/\s+/g, ' ').slice(0, 110)}`)
}

console.log(`\n汇总：有效完成 ${summary.ok}/${rows.length}；程序返回 ${summary.returned}（其中无效 ${summary.invalid}）；失败 ${summary.error}，空回答 ${summary.empty}`)
const invalidText = Object.entries(invalidReasons).map(([reason, count]) => `${reason} ${count}`).join('，')
if (invalidText) console.log(`无效完成原因：${invalidText}`)
console.log(`无成功正文读取：${summary.noRead}；无引用链接：${summary.noLink}；无搜索：${summary.noSearch}`)
console.log(`搜索 ${summary.searches} 次；正文读取成功/尝试 ${summary.readOk}/${summary.reads}；标注「仅据搜索摘要」${summary.labeled} 题`)
const reasonText = Object.entries(reasonCounts).map(([reason, count]) => `${reason} ${count}`).join('，') || '无'
console.log(`读取失败分类：${reasonText}`)
if (summary.audited) {
  console.log(`引用核对：已读 ${summary.citationRead}；仅摘要 ${summary.citationSnippet}；未通过 ${summary.citationUnverified}（共 ${summary.audited} 题有引用）`)
  if (summary.citationFinalUnlabeled || summary.citationDowngraded) {
    console.log(`最终展示：未标注摘要 ${summary.citationFinalUnlabeled} 条；已降级 ${summary.citationDowngraded} 条`)
  }
  if (problems.length) {
    console.log('\n未核实引用（按未核实处理）：')
    for (const item of problems) console.log(`  第 ${item.id} 题 [${auditLabels[item.status] ?? item.status}] ${item.label} ${item.url}`)
  }
}
const durations = rows.map(row => row.ms ?? 0).sort((left, right) => left - right)
const seconds = ms => `${(ms / 1000).toFixed(1)}s`
console.log(`中位耗时：${seconds(median(durations))}；P90：${seconds(durations[Math.ceil(durations.length * 0.9) - 1])}`)
const timed = rows.filter(row => row.timing)
if (timed.length) {
  console.log(`分段中位耗时（${timed.length} 题）：模型 ${seconds(median(timed.map(row => row.timing.modelMs)))}；搜索 ${seconds(median(timed.map(row => row.timing.searchMs)))}；读取 ${seconds(median(timed.map(row => row.timing.readMs)))}`)
}
const checked = rows.flatMap(row => row.quoteChecks ?? [])
if (checked.length) {
  const countQuotes = status => checked.filter(item => item.status === status).length
  console.log(`原文定位：匹配 ${countQuotes('matched')}；缺少引文 ${countQuotes('missing')}；找不到引文 ${countQuotes('not_found')}`)
}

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
