import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { diffRuns } from '../src/research/diff.ts'
import { createLedger } from '../src/research/ledger.ts'
import { renderReport } from '../src/research/report.ts'
import { snapshotFromRaw } from '../src/research/snapshot.ts'
import { verifyClaim } from '../src/research/verify.ts'
import type { ResearchRun, ResearchTask, SourceSnapshot, VerifiedClaim } from '../src/research/types.ts'

test('简报列出结论、核验状态和原文证据，未核实显示原因', () => {
  const task: ResearchTask = { id: 't1', question: '问题', searchLimit: 4, readLimit: 5 }
  const run: ResearchRun = { id: 'r1', taskId: 't1', startedAt: '', model: 'm', promptVersion: 'v1', status: 'done', searchQueries: [], fetches: [] }
  const snap: SourceSnapshot = { id: 's1', url: 'https://a/x', title: '标题', kind: 'html', fetchedAt: '', contentHash: 'abc', fragments: [{ index: 1, text: '原文片段' }] }
  const claims: VerifiedClaim[] = [
    { id: 'c1', statement: '已核实结论', basis: 'quoted', citations: [{ sourceId: 's1', location: 1, quote: '原文片段', url: 'https://a/x', status: 'matched' }] },
    { id: 'c2', statement: '编造结论', basis: 'quoted', citations: [{ sourceId: 's1', location: 1, quote: '不存在', url: 'https://a/x', status: 'not_found', reason: '找不到逐字引文' }] },
  ]
  const md = renderReport(run, task, [snap], claims)
  assert.match(md, /已核实结论/)
  assert.match(md, /引文已匹配/)
  assert.match(md, /编造结论/)
  assert.match(md, /未核实：找不到逐字引文/)
})

test('时间范围只在报告顶部提示一次', () => {
  const task: ResearchTask = { id: 't1', question: '问题', searchLimit: 4, readLimit: 5, timeRange: { start: '2024-01-01', end: '2024-12-31' } }
  const run: ResearchRun = { id: 'r1', taskId: 't1', startedAt: '', model: '', promptVersion: '', status: 'done', searchQueries: [], fetches: [] }
  const snap: SourceSnapshot = { id: 's1', url: 'https://a/x', title: '标题', kind: 'html', fetchedAt: '', contentHash: 'abc', fragments: [{ index: 1, text: '原文' }] }
  const md = renderReport(run, task, [snap, { ...snap, id: 's2' }], [])
  assert.match(md, /时间范围 2024-01-01 至 2024-12-31（发布时间未自动提取，需人工核对来源是否在范围内）[^]*## 结论/)
  assert.equal(md.match(/发布时间未自动提取/g)?.length, 1)
  assert.doesNotMatch(md, /发布日期未知/)
  assert.doesNotMatch(renderReport(run, { ...task, timeRange: undefined }, [], []), /时间范围/)
})

test('diffRuns 按 URL 与内容哈希分类新增/变化/缺失/未变', () => {
  const base: SourceSnapshot[] = [
    { id: 'a1', url: 'https://x/1', title: '', kind: 'html', fetchedAt: '', contentHash: 'h1', fragments: [{ index: 1, text: '旧' }] },
    { id: 'a2', url: 'https://x/2', title: '', kind: 'html', fetchedAt: '', contentHash: 'h2', fragments: [] },
  ]
  const cur: SourceSnapshot[] = [
    { id: 'b1', url: 'https://x/1', title: '', kind: 'html', fetchedAt: '', contentHash: 'h1x', fragments: [{ index: 1, text: '新' }] },
    { id: 'b2', url: 'https://x/3', title: '', kind: 'html', fetchedAt: '', contentHash: 'h3', fragments: [] },
  ]
  const older = { ...base[0], id: 'b0', fetchedAt: '2026-01-01' }
  const diff = diffRuns([...base, older], cur)
  assert.deepEqual(diff.added, ['https://x/3'])
  assert.deepEqual(diff.changed, ['https://x/1'])
  assert.deepEqual(diff.missing, ['https://x/2'])
  assert.deepEqual(diff.unchanged, [])
  cur[0].fetchedAt = '2026-01-02'
  const d = diffRuns(base, [...cur, older])
  assert.deepEqual(d, diffRuns(base, [older, ...cur]))
  assert.deepEqual(d.added, ['https://x/3'])
  assert.deepEqual(d.changed, ['https://x/1'])
  assert.deepEqual(d.missing, ['https://x/2'])
  assert.deepEqual(d.unchanged, [])
})

test('简报标注推导与证据不足，并列出读取失败原因', () => {
  const task: ResearchTask = { id: 't1', question: '问题', searchLimit: 4, readLimit: 5 }
  const run: ResearchRun = {
    id: 'r1', taskId: 't1', startedAt: '', model: 'm', promptVersion: 'v1', status: 'done',
    searchQueries: [], fetches: [
      { url: 'https://a/ok', ok: true },
      { url: 'https://a/dead', ok: false, code: 'read_timeout', reason: '读取超过 15 秒' },
    ],
  }
  const snap: SourceSnapshot = { id: 's1', url: 'https://a/x', title: '标题', kind: 'html', fetchedAt: '', contentHash: 'abc', fragments: [{ index: 1, text: '正文' }] }
  const claims: VerifiedClaim[] = [
    { id: 'c1', statement: '推导结论', basis: 'derived', reasoning: 'NASA 32 ± 2 分钟（原文）→ 与 33 ± 1 相交 → 相容', citations: [{ sourceId: 's1', location: 1, quote: '正文', url: 'https://a/x', status: 'matched' }] },
    { id: 'c2', statement: '无法核实', basis: 'deficient', reasoning: '仅搜索摘要', citations: [] },
  ]
  const md = renderReport(run, task, [snap], claims)
  assert.match(md, /（推导）/)
  assert.match(md, /32 ± 2 分钟/)
  assert.match(md, /（证据不足）/)
  assert.match(md, /仅搜索摘要/)
  assert.match(md, /资料获取/)
  assert.match(md, /read_timeout|超时/)
  assert.match(md, /读取超过 15 秒/)
})

test('research-cli verify 写出可核查 report.md', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rcli-'))
  try {
    const ledger = createLedger(root)
    await ledger.saveTask({ id: 't1', question: '问题', searchLimit: 4, readLimit: 5 })
    const run = await ledger.startRun('t1')
    await ledger.saveSnapshot('t1', run.id, { id: 's1', url: 'https://a/s1', title: 's1', kind: 'html', fetchedAt: '', contentHash: 'h', fragments: [{ index: 1, text: '原文片段' }] })
    await ledger.saveClaims('t1', run.id, [{ id: 'c1', statement: '结论', basis: 'quoted', citations: [{ sourceId: 's1', location: 1, quote: '原文片段' }] }])
    await ledger.finishRun('t1', run.id, 'done')
    await ledger.saveTask({ id: 't1', question: '新问题', searchLimit: 1, readLimit: 1 })
    const cli = fileURLToPath(new URL('../src/research-cli.ts', import.meta.url))
    execFileSync(process.execPath, [cli, 'verify', '--task', 't1', '--run', run.id, '--root', root], { stdio: 'pipe' })
    const report = await readFile(join(root, 't1', 'runs', run.id, 'report.md'), 'utf8')
    assert.match(report, /^# 问题\n/)
    assert.match(report, /引文已匹配/)
    const failed = spawnSync(process.execPath, [cli, 'compare', '--task', 't1', '--run-a', run.id, '--run-b', 'missing', '--root', root], { encoding: 'utf8' })
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /missing/)
    const sources = join(root, 't1', 'runs', run.id, 'sources')
    await rm(sources, { recursive: true })
    await writeFile(sources, '')
    await assert.rejects(ledger.loadSnapshots('t1', run.id), { code: 'ENOTDIR' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('verify 文本引文失配退出非零且报告仍可读', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rcli-'))
  try {
    const ledger = createLedger(root)
    await ledger.saveTask({ id: 't1', question: '问题', searchLimit: 4, readLimit: 5 })
    const run = await ledger.startRun('t1')
    await ledger.saveSnapshot('t1', run.id, { id: 's1', url: 'https://a/s1', title: 's1', kind: 'html', fetchedAt: '', contentHash: 'h', fragments: [{ index: 1, text: '原文片段' }] })
    await ledger.saveClaims('t1', run.id, [{ id: 'c1', statement: '结论', basis: 'quoted', citations: [{ sourceId: 's1', location: 1, quote: '不存在的引文' }] }])
    await ledger.finishRun('t1', run.id, 'done')
    const cli = fileURLToPath(new URL('../src/research-cli.ts', import.meta.url))
    const failed = spawnSync(process.execPath, [cli, 'verify', '--task', 't1', '--run', run.id, '--root', root], { encoding: 'utf8' })
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /引文核验未通过/)
    assert.match(failed.stderr, /report\.md/)
    const report = await readFile(join(root, 't1', 'runs', run.id, 'report.md'), 'utf8')
    assert.match(report, /未核实：找不到逐字引文/)
    assert.match(report, /不存在的引文/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('verify 图像证据损坏仍退出非零（现有行为回归）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rcli-'))
  try {
    const ledger = createLedger(root)
    await ledger.saveTask({ id: 't1', question: '问题', searchLimit: 4, readLimit: 5 })
    const run = await ledger.startRun('t1')
    const bytes = Buffer.from('actual-image-bytes')
    const other = Buffer.from('some-other-bytes')
    await ledger.saveImageEvidence('t1', run.id, {
      id: 'e1', snapshotId: 's1', pageUrl: 'https://a/p', imageUrl: 'https://a/p.png',
      capturedAt: '', mediaType: 'image/png', byteSize: bytes.length,
      sha256: createHash('sha256').update(other).digest('hex'),
      file: 'images/e1.png', visionStatus: 'observed', observation: '图中日期',
    }, bytes)
    await ledger.saveClaims('t1', run.id, [{ id: 'c1', statement: '结论', basis: 'quoted', citations: [{ sourceId: 'e1', location: 1, quote: '图中日期', kind: 'image' }] }])
    await ledger.finishRun('t1', run.id, 'done')
    const cli = fileURLToPath(new URL('../src/research-cli.ts', import.meta.url))
    const failed = spawnSync(process.execPath, [cli, 'verify', '--task', 't1', '--run', run.id, '--root', root], { encoding: 'utf8' })
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /e1/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('报告明确标出零证据并链接到 PDF 实际页码', () => {
  const task: ResearchTask = { id: 't1', question: '报名', searchLimit: 0, readLimit: 1 }
  const run: ResearchRun = { id: 'r1', taskId: 't1', startedAt: '', model: '', promptVersion: '', status: 'done', searchQueries: [], fetches: [] }
  const source = snapshotFromRaw({
    url: 'https://a/guide.pdf', title: '指南', text: '',
    pdf: { pages: [{ page: 3, text: '报名详见官网' }, { page: 4, text: '审核时间另行通知' }] },
  }, 's1')
  source.previewTruncated = false
  const claims: VerifiedClaim[] = [
    verifyClaim({ id: 'c1', statement: '报名方式', citations: [{ sourceId: 's1', location: 3, quote: '报名详见官网' }] }, new Map([[source.id, source]])),
    verifyClaim({ id: 'c2', statement: '错误页码', citations: [{ sourceId: 's1', location: 4, quote: '报名详见官网' }] }, new Map([[source.id, source]])),
    { id: 'c3', statement: '缺少引文', basis: 'deficient', citations: [] },
    verifyClaim({ id: 'c4', statement: '超出页数', citations: [{ sourceId: 's1', location: 9, quote: '报名详见官网' }] }, new Map([[source.id, source]])),
    verifyClaim({ id: 'c5', statement: '未知来源', citations: [{ sourceId: 'unknown', location: 2, quote: '报名详见官网' }] }, new Map()),
  ]
  const md = renderReport(run, task, [source], claims)
  assert.match(md, /第 3 页\]\(<https:\/\/a\/guide\.pdf#page=3>\)/)
  assert.match(md, /错误页码（证据不足）\n  - s1 第 4 页/)
  assert.match(md, /超出页数（证据不足）\n  - s1 第 9 页/)
  assert.match(md, /未知来源（证据不足）\n  - unknown 位置 2/)
  assert.match(md, /PDF 最多提取前 8 页/)
  assert.doesNotMatch(md, /模型预览已截断/)
  assert.match(md, /缺少引文（证据不足）/)
  assert.match(renderReport(run, task, [], []), /暂无可在快照原文或图像证据中定位的引文/)
})

test('研究 CLI 不再套用 120 秒期限，仍响应 Ctrl+C', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rcli-limit-'))
  try {
    const taskFile = join(root, 'task.json')
    await writeFile(taskFile, JSON.stringify({ id: 'long', question: '报名', searchLimit: 0, readLimit: 0 }))
    const cli = new URL('../src/research-cli.ts', import.meta.url).href
    const simulated = [
      'const realTimeout = AbortSignal.timeout.bind(AbortSignal)',
      'AbortSignal.timeout = ms => ms === 120000 ? AbortSignal.abort(new Error("模拟超过 120 秒")) : realTimeout(ms)',
      'globalThis.fetch = async (url, options) => {',
      '  if (process.env.EMIT_SIGINT) process.emit("SIGINT")',
      '  options.signal.throwIfAborted()',
      '  return Response.json({ choices: [{ message: { content: "证据不足。" } }] })',
      '}',
      'process.argv = ["node", "research-cli.ts", "run", "--task-file", process.argv[1], "--root", process.argv[2]]',
      'await import(' + JSON.stringify(cli) + ')',
    ]
    const env = { DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_MODEL: 'fixture', TAVILY_API_KEY: 'fixture' }
    const args = ['--input-type=module', '-e', simulated.join('\n'), taskFile, root]
    const done = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
    assert.match(done.stdout, /简报/)
    const cancelled = spawnSync(process.execPath, args, { cwd: root, env: { ...env, EMIT_SIGINT: '1' }, encoding: 'utf8' })
    assert.equal(cancelled.status, 130, cancelled.stderr)
    assert.match(cancelled.stderr, /任务已取消/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('简报渲染图像证据节与图像引文，损坏时标注证据编号', () => {
  const task: ResearchTask = { id: 't1', question: '海报日期', searchLimit: 4, readLimit: 5 }
  const run: ResearchRun = { id: 'r1', taskId: 't1', startedAt: '', model: 'm', promptVersion: 'v1', status: 'done', searchQueries: [], fetches: [] }
  const images = [{
    id: 'e1', snapshotId: 's1', pageUrl: 'https://a/p', imageUrl: 'https://a/p.png',
    capturedAt: '2026-01-01T00:00:00Z', mediaType: 'image/png', byteSize: 3, sha256: 'abc123',
    file: 'images/e1.png', visionStatus: 'observed' as const, observation: '图中日期 2026-12-31', visionModel: 'mock',
  }]
  const claims: VerifiedClaim[] = [{
    id: 'c1', statement: '截止日期 2026-12-31', basis: 'quoted', citations: [{
      sourceId: 'e1', location: 1, quote: '图中日期', url: 'https://a/p.png', status: 'image_verified',
      citationKind: 'image', file: 'images/e1.png',
    }],
  }]
  const md = renderReport(run, task, [], claims, images)
  assert.match(md, /图像证据/)
  assert.match(md, /\[图 e1\]\(images\/e1\.png\)/)
  assert.match(md, /图中日期 2026-12-31/)
  const corrupt = renderReport(run, task, [], [{
    id: 'c1', statement: 'x', basis: 'quoted', citations: [{
      sourceId: 'e1', location: 1, quote: '图中日期', url: 'https://a/p.png', status: 'image_corrupt',
      citationKind: 'image', file: 'images/e1.png', reason: '图片文件与账本哈希不符（证据 e1 已损坏）',
    }],
  }], images)
  assert.match(corrupt, /证据 e1 已损坏/)
})

test('diffRuns 报告图像换图与未采集', () => {
  const image = (sha256: string) => ({
    id: 'e1', snapshotId: 's1', pageUrl: 'https://x/1', imageUrl: 'https://x/p.png',
    capturedAt: '', mediaType: 'image/png', byteSize: 1, sha256, file: 'images/e1.png', visionStatus: 'observed' as const,
  })
  const diff = diffRuns([], [], [image('aaa')], [image('bbb')])
  assert.deepEqual(diff.images?.changed, ['https://x/1\u0000https://x/p.png'])
  const uncaptured = diffRuns([], [], [image('aaa')], [])
  assert.deepEqual(uncaptured.images?.removed, ['https://x/1\u0000https://x/p.png'])
  assert.deepEqual(uncaptured.images?.uncaptured, [{ pageUrl: 'https://x/1', run: 'a' }])
})
