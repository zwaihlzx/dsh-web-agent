import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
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

    const snap: SourceSnapshot = { id: 's1', url: 'https://a/x', title: 'T', kind: 'html', fetchedAt: '2026-01-01T00:00:00Z', contentHash: 'h', fragments: [{ index: 1, text: '正文' }] }
    await ledger.saveSnapshot('t1', run.id, snap)
    assert.deepEqual((await ledger.loadSnapshots('t1', run.id)).map(s => s.id), ['s1'])

    await ledger.saveClaims('t1', run.id, [{ id: 'c1', statement: '结论', basis: 'deficient', citations: [] }])
    assert.deepEqual((await ledger.loadClaims('t1', run.id)).map(c => c.statement), ['结论'])

    await ledger.finishRun('t1', run.id, 'done')
    const stored = JSON.parse(await readFile(join(root, 't1', 'runs', run.id, 'run.json'), 'utf8'))
    assert.equal(stored.status, 'done')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('账本保存图像证据：文件落地 + evidence.json 可读回 + 哈希稳定', async () => {
  const root = await mkdtemp(join(tmpdir(), 'img-ledger-'))
  try {
    const ledger = createLedger(root)
    await ledger.saveTask({ id: 't1', question: 'q', searchLimit: 4, readLimit: 5 })
    const run = await ledger.startRun('t1')
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const sha = createHash('sha256').update(bytes).digest('hex')
    const evidence = {
      id: 'e1', snapshotId: 's1', pageUrl: 'https://a/p', imageUrl: 'https://a/poster.png',
      capturedAt: '2026-01-01T00:00:00Z', mediaType: 'image/png', byteSize: bytes.length,
      sha256: sha,
      file: 'images/e1.png', visionStatus: 'captured' as const,
    }
    await ledger.saveImageEvidence('t1', run.id, evidence, bytes)
    const loaded = await ledger.loadImageEvidence('t1', run.id)
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0].sha256, sha)
    assert.deepEqual(await ledger.loadImageFile('t1', run.id, 'images/e1.png'), bytes)
    await ledger.saveImageEvidence('t1', run.id, { ...evidence, id: 'e2', visionStatus: 'observed', observation: 'ok' }, bytes)
    assert.equal((await ledger.loadImageEvidence('t1', run.id)).length, 2)
    await assert.rejects(ledger.loadImageFile('t1', run.id, 'images/nope.png'), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
