import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolExecutionError } from '../src/core/tools/execution-error.ts'
import { createLedger } from '../src/research/ledger.ts'
import { createReadImageTool } from '../src/research/vision-tool.ts'
import type { ImageEvidence, SourceSnapshot } from '../src/research/types.ts'

const bytes = Buffer.from([1, 2, 3, 4])
const sha = createHash('sha256').update(bytes).digest('hex')
const snap = (id: string, imgs: { id: string; url: string; alt?: string }[]): SourceSnapshot => ({
  id, url: 'https://a/' + id, title: id, kind: 'html', fetchedAt: '', contentHash: 'h',
  fragments: [{ index: 1, text: '正文' }],
  images: imgs.map(i => ({ ...i, snapshotId: id })),
})

test('选中候选图：先落盘再读图，返回证据编号与观察，调用量受预算限制', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vt-'))
  try {
    const ledger = createLedger(root)
    await ledger.saveTask({ id: 't1', question: 'q', searchLimit: 4, readLimit: 5 })
    const run = await ledger.startRun('t1')
    const collected: ImageEvidence[] = []
    let visionCalls = 0
    const tool = createReadImageTool({
      snapshots: new Map([['s1', snap('s1', [{ id: 'i1', url: 'https://a/p1.png', alt: '招生海报 截止日期' }])]]),
      task: { id: 't1', question: '招生海报里的截止日期是哪天', searchLimit: 0, readLimit: 1 },
      ledger, taskId: 't1', runId: run.id,
      vision: { observe: async () => { visionCalls++; return { text: '海报显示截止日期 2026-12-31', model: 'mock' } } },
      images: { fetch: async url => ({ bytes, mediaType: 'image/png', finalUrl: url }) },
      plan: { budgetPerPage: 3, budgetTotal: 6 },
      onEvidence: e => collected.push(e),
    })
    const output = await tool.execute({}, { signal: new AbortController().signal })
    const parsed = JSON.parse(output) as { images: { id: string; observation: string; sha256: string }[] }
    assert.equal(parsed.images.length, 1)
    assert.equal(parsed.images[0].id, 'e1')
    assert.match(parsed.images[0].observation, /2026-12-31/)
    assert.equal(parsed.images[0].sha256, sha)
    assert.equal(visionCalls, 1)
    // 先落盘再读图：文件与 evidence.json 已写入，且被引用到回调
    const saved = await ledger.loadImageEvidence('t1', run.id)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].sha256, sha)
    assert.equal(saved[0].visionStatus, 'observed')
    assert.equal(collected.length, 1)
    assert.equal(collected[0].id, 'e1')
    // 已读候选不重复下载：第二次调用返回空
    const second = JSON.parse(await tool.execute({}, { signal: new AbortController().signal })) as { images: unknown[] }
    assert.deepEqual(second.images, [])
    assert.equal(collected.length, 1)
    assert.equal(collected[0].id, 'e1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('识图失败保留证据并标记 failed；候选不足时返回空结果', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vt2-'))
  try {
    const ledger = createLedger(root)
    await ledger.saveTask({ id: 't1', question: 'q', searchLimit: 4, readLimit: 5 })
    const run = await ledger.startRun('t1')
    const tool = createReadImageTool({
      snapshots: new Map([['s1', snap('s1', [{ id: 'i1', url: 'https://a/p1.png' }])]]),
      task: { id: 't1', question: '日期', searchLimit: 0, readLimit: 1 },
      ledger, taskId: 't1', runId: run.id,
      vision: { observe: async () => ({ text: '', model: 'mock', error: '视觉响应缺少内容' }) },
      images: { fetch: async url => ({ bytes, mediaType: 'image/png', finalUrl: url }) },
      plan: { budgetPerPage: 3, budgetTotal: 6 },
      onEvidence: () => {},
    })
    await assert.rejects(
      tool.execute({}, { signal: new AbortController().signal }),
      (e: unknown) => e instanceof ToolExecutionError && e.code === 'vision_unavailable',
    )
    const saved = await ledger.loadImageEvidence('t1', run.id)
    assert.equal(saved.length, 1, '识图失败仍保留证据')
    assert.equal(saved[0].visionStatus, 'failed')
    assert.match(saved[0].visionError ?? '', /缺少内容/)
    const empty = createReadImageTool({
      snapshots: new Map([['s1', snap('s1', [])]]),
      task: { id: 't1', question: '日期', searchLimit: 0, readLimit: 1 },
      ledger, taskId: 't1', runId: run.id,
      vision: { observe: async () => ({ text: '', model: 'mock' }) },
      images: { fetch: async url => ({ bytes, mediaType: 'image/png', finalUrl: url }) },
      plan: { budgetPerPage: 3, budgetTotal: 6 },
      onEvidence: () => {},
    })
    const out = await empty.execute({}, { signal: new AbortController().signal })
    assert.equal(JSON.parse(out).images.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('总预算用尽时报 image_budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vt4-'))
  try {
    const ledger = createLedger(root)
    await ledger.saveTask({ id: 't1', question: 'q', searchLimit: 4, readLimit: 5 })
    const run = await ledger.startRun('t1')
    const candidates = Array.from({ length: 6 }, (_, i) => ({ id: `i${i + 1}`, url: `https://a/p${i}.png`, alt: '海报' }))
    const tool = createReadImageTool({
      snapshots: new Map([['s1', snap('s1', candidates)]]),
      task: { id: 't1', question: '海报日期', searchLimit: 0, readLimit: 1 },
      ledger, taskId: 't1', runId: run.id,
      vision: { observe: async () => ({ text: '日期', model: 'mock' }) },
      images: { fetch: async url => ({ bytes, mediaType: 'image/png', finalUrl: url }) },
      plan: { budgetPerPage: 3, budgetTotal: 2 },
      onEvidence: () => {},
    })
    const first = JSON.parse(await tool.execute({}, { signal: new AbortController().signal })) as { images: unknown[] }
    assert.equal(first.images.length, 2)
    await assert.rejects(
      tool.execute({}, { signal: new AbortController().signal }),
      (e: unknown) => e instanceof ToolExecutionError && e.code === 'image_budget',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('相关性排序优先 alt 命中问题关键词的图片，每页最多 3 张', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vt3-'))
  try {
    const ledger = createLedger(root)
    await ledger.saveTask({ id: 't1', question: 'q', searchLimit: 4, readLimit: 5 })
    const run = await ledger.startRun('t1')
    const fetched: string[] = []
    const tool = createReadImageTool({
      snapshots: new Map([['s1', snap('s1', [
        { id: 'i1', url: 'https://a/无关.png', alt: '风景照' },
        { id: 'i2', url: 'https://a/海报.png', alt: '招生海报截止日期' },
      ])]]),
      task: { id: 't1', question: '招生海报截止日期是哪天', searchLimit: 0, readLimit: 1 },
      ledger, taskId: 't1', runId: run.id,
      vision: { observe: async () => ({ text: '日期 2026-12-31', model: 'mock' }) },
      images: { fetch: async (url) => { fetched.push(url); return { bytes, mediaType: 'image/png', finalUrl: url } } },
      plan: { budgetPerPage: 3, budgetTotal: 6 },
      onEvidence: () => {},
    })
    const output = JSON.parse(await tool.execute({}, { signal: new AbortController().signal })) as
      { images: { id: string; observation?: string }[] }
    assert.deepEqual(output.images.map(i => i.id), ['e1', 'e2'])
    assert.deepEqual(fetched, ['https://a/海报.png', 'https://a/无关.png'], '相关性高的海报先下载')
    assert.match(output.images[0].observation ?? '', /2026-12-31/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('坏图片不中断剩余候选，重复调用不刷新单页预算', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vt-'))
  try {
    const ledger = createLedger(root)
    const task = { id: 't1', question: '报名时间', searchLimit: 0, readLimit: 1 }
    const run = await ledger.startRun(task.id, { task })
    const imgs = ['blocked', 'ok', 'extra'].map((name, i) => ({ id: 'i' + (i + 1), url: 'https://a/' + name + '.png' }))
    const tool = createReadImageTool({
      snapshots: new Map([['s1', snap('s1', imgs)]]),
      task, ledger, taskId: task.id, runId: run.id,
      plan: { budgetPerPage: 2 },
      vision: { observe: async () => ({ text: '报名时间在图上', model: 'mock' }) },
      images: {
        fetch: async (url) => {
          if (url === imgs[0].url) throw new ToolExecutionError('image_fetch_failed', '图片无法读取')
          return { bytes, mediaType: 'image/png', finalUrl: 'https://a/final.png' }
        },
      },
    })
    const context = { signal: new AbortController().signal }
    const first = JSON.parse(await tool.execute({}, context))
    assert.equal(first.failures[0].imageUrl, imgs[0].url)
    assert.equal(first.images[0].imageUrl, 'https://a/final.png')
    assert.deepEqual(JSON.parse(await tool.execute({}, context)).images, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
