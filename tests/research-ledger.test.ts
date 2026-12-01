import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLedger } from '../src/research/ledger.ts'
import type { ResearchTask, SourceSnapshot } from '../src/research/types.ts'

test('账本保存并读回任务、运行、快照和结论', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ledger-'))
  try {
    const ledger = createLedger(root)
    const task: ResearchTask = { id: 't1', question: '问题', searchLimit: 4, readLimit: 5 }
    await ledger.saveTask(task)
    assert.deepEqual(await ledger.loadTask('t1'), task)

    const run = await ledger.startRun('t1')
    assert.equal(run.taskId, 't1')
    assert.equal(run.status, 'running')

    const snap: SourceSnapshot = { id: 's1', url: 'https://a/x', title: 'T', kind: 'html', fetchedAt: '2026-01-01T00:00:00Z', contentHash: 'h', truncated: false, fragments: [{ index: 1, text: '正文' }] }
    await ledger.saveSnapshot('t1', run.id, snap)
    assert.deepEqual((await ledger.loadSnapshots('t1', run.id)).map(s => s.id), ['s1'])

    await ledger.saveClaims('t1', run.id, [{ id: 'c1', statement: '结论', citations: [] }])
    assert.deepEqual((await ledger.loadClaims('t1', run.id)).map(c => c.statement), ['结论'])

    await ledger.finishRun('t1', run.id, 'done')
    const stored = JSON.parse(await readFile(join(root, 't1', 'runs', run.id, 'run.json'), 'utf8'))
    assert.equal(stored.status, 'done')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
