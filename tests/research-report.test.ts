import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { diffRuns } from '../src/research/diff.ts'
import { createLedger } from '../src/research/ledger.ts'
import { renderReport } from '../src/research/report.ts'
import type { ResearchRun, ResearchTask, SourceSnapshot, VerifiedClaim } from '../src/research/types.ts'

test('简报列出结论、核验状态和原文证据，未核实显示原因', () => {
  const task: ResearchTask = { id: 't1', question: '问题', searchLimit: 4, readLimit: 5 }
  const run: ResearchRun = { id: 'r1', taskId: 't1', startedAt: '', model: 'm', promptVersion: 'v1', status: 'done', searchQueries: [], fetches: [] }
  const snap: SourceSnapshot = { id: 's1', url: 'https://a/x', title: '标题', kind: 'html', fetchedAt: '', contentHash: 'abc', truncated: false, fragments: [{ index: 1, text: '原文片段' }] }
  const claims: VerifiedClaim[] = [
    { id: 'c1', statement: '已核实结论', citations: [{ sourceId: 's1', location: 1, quote: '原文片段', url: 'https://a/x', status: 'matched' }] },
    { id: 'c2', statement: '编造结论', citations: [{ sourceId: 's1', location: 1, quote: '不存在', url: 'https://a/x', status: 'not_found', reason: '找不到逐字引文' }] },
  ]
  const md = renderReport(run, task, [snap], claims)
  assert.match(md, /已核实结论/)
  assert.match(md, /引文已匹配/)
  assert.match(md, /编造结论/)
  assert.match(md, /未核实：找不到逐字引文/)
})

test('有时间范围的任务对无发布日期的来源标注', () => {
  const task: ResearchTask = { id: 't1', question: '问题', searchLimit: 4, readLimit: 5, timeRange: { start: '2024-01-01', end: '2024-12-31' } }
  const run: ResearchRun = { id: 'r1', taskId: 't1', startedAt: '', model: '', promptVersion: '', status: 'done', searchQueries: [], fetches: [] }
  const snap: SourceSnapshot = { id: 's1', url: 'https://a/x', title: '标题', kind: 'html', fetchedAt: '', contentHash: 'abc', truncated: false, fragments: [{ index: 1, text: '原文' }] }
  const md = renderReport(run, task, [snap], [])
  assert.match(md, /发布日期未知，不能证明发生在范围内/)
})

test('diffRuns 按 URL 与内容哈希分类新增/变化/缺失/未变', () => {
  const base: SourceSnapshot[] = [
    { id: 'a1', url: 'https://x/1', title: '', kind: 'html', fetchedAt: '', contentHash: 'h1', truncated: false, fragments: [] },
    { id: 'a2', url: 'https://x/2', title: '', kind: 'html', fetchedAt: '', contentHash: 'h2', truncated: false, fragments: [] },
  ]
  const cur: SourceSnapshot[] = [
    { id: 'b1', url: 'https://x/1', title: '', kind: 'html', fetchedAt: '', contentHash: 'h1x', truncated: false, fragments: [] },
    { id: 'b2', url: 'https://x/3', title: '', kind: 'html', fetchedAt: '', contentHash: 'h3', truncated: false, fragments: [] },
  ]
  const d = diffRuns(base, cur)
  assert.deepEqual(d.added, ['https://x/3'])
  assert.deepEqual(d.changed, ['https://x/1'])
  assert.deepEqual(d.missing, ['https://x/2'])
  assert.deepEqual(d.unchanged, [])
})

test('research-cli verify 写出可核查 report.md', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rcli-'))
  try {
    const ledger = createLedger(root)
    await ledger.saveTask({ id: 't1', question: '问题', searchLimit: 4, readLimit: 5 })
    const run = await ledger.startRun('t1')
    await ledger.saveSnapshot('t1', run.id, { id: 's1', url: 'https://a/s1', title: 's1', kind: 'html', fetchedAt: '', contentHash: 'h', truncated: false, fragments: [{ index: 1, text: '原文片段' }] })
    await ledger.saveClaims('t1', run.id, [{ id: 'c1', statement: '结论', citations: [{ sourceId: 's1', location: 1, quote: '原文片段' }] }])
    await ledger.finishRun('t1', run.id, 'done')
    const cli = fileURLToPath(new URL('../src/research-cli.ts', import.meta.url))
    execFileSync(process.execPath, [cli, 'verify', '--task', 't1', '--run', run.id, '--root', root], { stdio: 'pipe' })
    const report = await readFile(join(root, 't1', 'runs', run.id, 'report.md'), 'utf8')
    assert.match(report, /引文已匹配/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
