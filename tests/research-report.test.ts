import assert from 'node:assert/strict'
import test from 'node:test'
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
