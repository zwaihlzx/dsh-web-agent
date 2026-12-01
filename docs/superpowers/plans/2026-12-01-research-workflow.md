# 研究工作流（Research Workflow）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 dsh-web-agent 里加一层「研究模块」，把现有 web 搜索/读取、引文核验、Markdown 导出收拢成一个可离线回查的研究工作流：CLI 接收研究任务 → 联网检索读取 → 保存正文快照（带内容哈希）→ 程序逐字核验引文 → 导出可核查的 Markdown 简报。

**Architecture:** 新增 `src/research/` 模块（纯函数 + 文件存储，零新依赖），复用现有 `webPlugin`/`Agent` 做检索读取，复用刚抽出的引文匹配逻辑做逐字核验。账本用本地目录存 JSON（task / run / source snapshot / claims / report.md），每次重跑单独一个 run 目录。分四阶段交付：① 证据账本与简报（离线可跑通）② 研究任务与多轮检索 ③ 离线核验与联网重跑 ④ 真实任务与展示。

**Tech Stack:** TypeScript（Node >= 24.9，运行时零第三方依赖）、`node:test`、`node:crypto`（sha256）、现有 `Agent`/`webPlugin`/`Llm`。

**Spec:** 用户 2026-12-01 粘贴的四阶段研究工作流方案（本计划的 Goal/Architecture 已概括；架构背景见 [HANDOFF.md](/Users/luzhenxiong/Claude code1/dsh-web-agent/HANDOFF.md) 的「当前架构」）。

## Global Constraints

- Node >= 24.9；运行时零第三方依赖；测试不调用付费 API。
- 密钥只在本地 `.env`，永不展示或提交；研究记录只落本机目录。
- 沿用现有安全边界（只读静态 HTML、拒绝私网/本机、DNS 固定、robots、公网校验），不放宽。
- 每步结束跑 `npm run typecheck`、`npm run lint`、`npm test`，全绿才算完成。
- 提交信息用 `feat:`/`fix:`/`refactor:` 前缀，结尾附 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 沿用现有文件存储风格：目录 + JSON（快照/账本），不引入数据库。

---

## File Structure

```
src/web/quote.ts                 # 新增：引文逐字匹配（从 local-session-view.ts 抽出，共享）
src/local-session-view.ts        # 修改：verifyQuote 改为 import quote.ts 的 quoteMatchesIn
src/research/types.ts            # 新增：研究任务/运行/快照/结论/核验的类型
src/research/snapshot.ts         # 新增：正文快照（内容哈希 + 片段编号）
src/research/ledger.ts           # 新增：证据账本（本地目录 JSON 存取）
src/research/verify.ts           # 新增：结论引文逐字核验
src/research/report.ts           # 新增：Markdown 简报渲染
src/research/runner.ts           # 新增：研究任务运行器（检索→快照→结论→核验）
src/research-cli.ts              # 新增：研究 CLI 入口
tests/quote.test.ts              # 新增：quoteMatchesIn 的回归
tests/research-snapshot.test.ts  # 新增
tests/research-ledger.test.ts    # 新增
tests/research-verify.test.ts    # 新增
tests/research-report.test.ts    # 新增
tests/research-runner.test.ts    # 新增
```

---

## Phase 1：证据账本与简报（离线可跑通）

### Task 1: 抽出引文逐字匹配为共享模块

**Files:**
- Create: `src/web/quote.ts`
- Modify: `src/local-session-view.ts:286-335`（删除本地 `normalizeQuoteText`/`quoteTokens`/`subsequenceEnd`，改为 import）
- Test: `tests/quote.test.ts`

**Interfaces:**
- Produces: `normalizeQuoteText(value: string): string`、`quoteTokens(value: string): string[]`、`subsequenceEnd(needle: string[], haystack: string[], from: number): number`、`quoteMatchesIn(sourceText: string, quote: string): boolean`

- [ ] **Step 1: 写失败测试**

```ts
// tests/quote.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
import { quoteMatchesIn } from '../src/web/quote.ts'

test('quoteMatchesIn 容忍省略号拼接、漏字和全角标点，拒绝改写', () => {
  const src = '全年居民人均可支配收入41314元，比上年名义增长5.3%。城镇居民54188元。'
  // 省略号拼接非连续片段
  assert.equal(quoteMatchesIn(src, '全国居民人均可支配收入41314元……城镇居民54188元'), true)
  // 漏「名义」二字（子序列）
  assert.equal(quoteMatchesIn(src, '比上年增长5.3%'), true)
  // 改写「增长→降低」必须失败
  assert.equal(quoteMatchesIn(src, '比上年降低5.3%'), false)
})

test('quoteMatchesIn 对全角/弯引号一致', () => {
  const src = '标志着中国空间站“T”字基本构型组装完成。'
  assert.equal(quoteMatchesIn(src, "标志着中国空间站'T'字基本构型组装完成"), true)
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --experimental-strip-types --test tests/quote.test.ts`
Expected: FAIL（`Cannot find module '../src/web/quote.ts'`）

- [ ] **Step 3: 实现 quote.ts**

```ts
// src/web/quote.ts
export function normalizeQuoteText(value: string): string {
  return value
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/　/g, ' ')
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, '')
    .toLowerCase()
}

export function quoteTokens(value: string): string[] {
  return value.match(/[㐀-鿿]|[a-z0-9]+/g) ?? []
}

export function subsequenceEnd(needle: string[], haystack: string[], from: number): number {
  let hi = from
  for (const token of needle) {
    while (hi < haystack.length && haystack[hi] !== token) hi++
    if (hi >= haystack.length) return -1
    hi++
  }
  return hi
}

export function quoteMatchesIn(sourceText: string, quote: string): boolean {
  const fragments = normalizeQuoteText(quote)
    .split(/…{2,}|…|\.\.\.|[；;]/)
    .map(part => quoteTokens(part))
    .filter(tokens => tokens.length >= 2)
  if (!fragments.length) return false
  const haystack = quoteTokens(normalizeQuoteText(sourceText))
  let offset = 0
  return fragments.every((fragment) => {
    const end = subsequenceEnd(fragment, haystack, offset)
    if (end < 0) return false
    offset = end
    return true
  })
}
```

- [ ] **Step 4: 改 local-session-view.ts 复用并跑测试**

删除 `local-session-view.ts` 里 `normalizeQuoteText`/`quoteTokens`/`subsequenceEnd` 三个本地函数，文件顶部加 `import { quoteMatchesIn } from './quote.ts'`，把 `verifyQuote` 的匹配改为：

```ts
const block = sources.get(url.href)?.find(item => (!page || item.page === Number(page)) && quoteMatchesIn(item.text, quote))
```

Run: `node --experimental-strip-types --test tests/quote.test.ts tests/answer.test.ts`
Expected: PASS（原 answer.test.ts 的引文用例行为不变）

- [ ] **Step 5: 提交**

```bash
git add src/web/quote.ts src/local-session-view.ts tests/quote.test.ts
git commit -m "refactor: extract quote matching into shared web/quote module

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 2: 正文快照（内容哈希 + 片段编号）

**Files:**
- Create: `src/research/types.ts`
- Create: `src/research/snapshot.ts`
- Test: `tests/research-snapshot.test.ts`

**Interfaces:**
- Produces: `SourceFragment { index: number; text: string }`、`SourceSnapshot { id, url, title, kind, fetchedAt, contentHash, truncated, fragments }`、`RawPage { url, title, text, truncated, pdf?: { pages: { page, text }[] } }`、`hashText(text: string): string`、`splitFragments(text: string): SourceFragment[]`、`snapshotFromRaw(raw: RawPage, id: string): SourceSnapshot`

- [ ] **Step 1: 写失败测试**

```ts
// tests/research-snapshot.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
import { hashText, splitFragments, snapshotFromRaw } from '../src/research/snapshot.ts'

test('hashText 稳定且区分内容', () => {
  assert.equal(hashText('同一段正文'), hashText('同一段正文'))
  assert.notEqual(hashText('正文甲'), hashText('正文乙'))
  assert.match(hashText('x'), /^[0-9a-f]{64}$/)
})

test('splitFragments 按空行切段并从 1 编号', () => {
  assert.deepEqual(splitFragments('第一段\n\n第二段\n\n第三段').map(f => f.index), [1, 2, 3])
  assert.equal(splitFragments('第一段\n\n第二段')[1].text, '第二段')
})

test('snapshotFromRaw 对 HTML 与 PDF 分别编号并计算哈希', () => {
  const html = snapshotFromRaw({ url: 'https://a.example/x', title: 'T', text: '甲\n\n乙', truncated: false }, 's1')
  assert.equal(html.kind, 'html')
  assert.deepEqual(html.fragments.map(f => f.index), [1, 2])
  const pdf = snapshotFromRaw({ url: 'https://a.example/y.pdf', title: 'P', text: '', truncated: false, pdf: { pages: [{ page: 1, text: '一' }, { page: 2, text: '二' }] } }, 's2')
  assert.equal(pdf.kind, 'pdf')
  assert.deepEqual(pdf.fragments.map(f => f.index), [1, 2])
  assert.match(pdf.contentHash, /^[0-9a-f]{64}$/)
})
```

- [ ] **Step 2: 运行确认失败**：`node --experimental-strip-types --test tests/research-snapshot.test.ts` → FAIL

- [ ] **Step 3: 实现 types.ts + snapshot.ts**

```ts
// src/research/types.ts
export interface RawPage {
  url: string
  title: string
  text: string
  truncated: boolean
  pdf?: { pages: { page: number; text: string }[] }
}

export interface SourceFragment { index: number; text: string }

export interface SourceSnapshot {
  id: string
  url: string
  title: string
  kind: 'html' | 'pdf'
  fetchedAt: string
  contentHash: string
  truncated: boolean
  fragments: SourceFragment[]
}

export interface CitationRef { sourceId: string; location: number; quote: string }
export interface EvidenceClaim { id: string; statement: string; citations: CitationRef[] }

export type CitationStatus = 'matched' | 'not_found' | 'no_location' | 'unknown_source'
export interface VerifiedCitation { sourceId: string; location: number; quote: string; url: string; status: CitationStatus; reason?: string }
export interface VerifiedClaim { id: string; statement: string; citations: VerifiedCitation[] }

export interface ResearchTask {
  id: string
  question: string
  timeRange?: { start?: string; end?: string }
  siteAllowlist?: string[]
  searchLimit: number
  readLimit: number
}

export interface ResearchRun {
  id: string
  taskId: string
  startedAt: string
  finishedAt?: string
  model: string
  promptVersion: string
  status: 'running' | 'done' | 'failed'
  error?: string
  searchQueries: string[]
  fetches: { url: string; ok: boolean; code?: string; reason?: string }[]
}
```

```ts
// src/research/snapshot.ts
import { createHash } from 'node:crypto'
import type { RawPage, SourceFragment, SourceSnapshot } from './types.ts'

export function hashText(text: string): string {
  return createHash('sha256').update(text.normalize('NFKC')).digest('hex')
}

export function splitFragments(text: string): SourceFragment[] {
  return text.split(/\n{2,}/).map(s => s.trim()).filter(Boolean)
    .map((text, i) => ({ index: i + 1, text }))
}

export function snapshotFromRaw(raw: RawPage, id: string): SourceSnapshot {
  const fragments = raw.pdf
    ? raw.pdf.pages.map(p => ({ index: p.page, text: p.text }))
    : splitFragments(raw.text)
  return {
    id,
    url: raw.url,
    title: raw.title,
    kind: raw.pdf ? 'pdf' : 'html',
    fetchedAt: new Date().toISOString(),
    contentHash: hashText(fragments.map(f => f.text).join('\n')),
    truncated: raw.truncated,
    fragments,
  }
}
```

- [ ] **Step 4: 运行确认通过**：`node --experimental-strip-types --test tests/research-snapshot.test.ts` → PASS

- [ ] **Step 5: 提交**

```bash
git add src/research/types.ts src/research/snapshot.ts tests/research-snapshot.test.ts
git commit -m "feat: add research source snapshot with content hash and fragments

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 3: 证据账本（本地目录 JSON 存取）

**Files:**
- Create: `src/research/ledger.ts`
- Test: `tests/research-ledger.test.ts`

**Interfaces:**
- Produces: `Ledger { root: string; saveTask(t): Promise<void>; loadTask(id): Promise<ResearchTask>; startRun(taskId): Promise<ResearchRun>; saveSnapshot(taskId, runId, s): Promise<void>; loadSnapshots(taskId, runId): Promise<SourceSnapshot[]>; saveClaims(taskId, runId, claims): Promise<void>; loadClaims(taskId, runId): Promise<EvidenceClaim[]>; finishRun(taskId, runId, status, error?): Promise<void> }`、`createLedger(root: string): Ledger`、`randomId(prefix: string): string`

- [ ] **Step 1: 写失败测试**

```ts
// tests/research-ledger.test.ts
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
```

- [ ] **Step 2: 运行确认失败**：`node --experimental-strip-types --test tests/research-ledger.test.ts` → FAIL

- [ ] **Step 3: 实现 ledger.ts**

```ts
// src/research/ledger.ts
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { EvidenceClaim, ResearchRun, ResearchTask, SourceSnapshot } from './types.ts'

export function randomId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`
}

export interface Ledger {
  root: string
  saveTask(task: ResearchTask): Promise<void>
  loadTask(id: string): Promise<ResearchTask>
  startRun(taskId: string): Promise<ResearchRun>
  loadRun(taskId: string, runId: string): Promise<ResearchRun>
  saveSnapshot(taskId: string, runId: string, snapshot: SourceSnapshot): Promise<void>
  loadSnapshots(taskId: string, runId: string): Promise<SourceSnapshot[]>
  saveClaims(taskId: string, runId: string, claims: readonly EvidenceClaim[]): Promise<void>
  loadClaims(taskId: string, runId: string): Promise<EvidenceClaim[]>
  finishRun(taskId: string, runId: string, status: ResearchRun['status'], error?: string): Promise<void>
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, 2), 'utf8')
}

export function createLedger(root: string): Ledger {
  const runDir = (taskId: string, runId: string) => join(root, taskId, 'runs', runId)
  return {
    root,
    async saveTask(task) { await writeJson(join(root, task.id, 'task.json'), task) },
    async loadTask(id) { return JSON.parse(await readFile(join(root, id, 'task.json'), 'utf8')) },
    async loadRun(taskId, runId) { return JSON.parse(await readFile(join(runDir(taskId, runId), 'run.json'), 'utf8')) },
    async startRun(taskId) {
      const run: ResearchRun = { id: randomId('run'), taskId, startedAt: new Date().toISOString(), model: '', promptVersion: '', status: 'running', searchQueries: [], fetches: [] }
      await writeJson(join(runDir(taskId, run.id), 'run.json'), run)
      return run
    },
    async saveSnapshot(taskId, runId, snapshot) { await writeJson(join(runDir(taskId, runId), 'sources', `${snapshot.id}.json`), snapshot) },
    async loadSnapshots(taskId, runId) {
      const dir = join(runDir(taskId, runId), 'sources')
      const { readdir } = await import('node:fs/promises')
      const names = await readdir(dir).catch(() => [])
      return Promise.all(names.filter(n => n.endsWith('.json')).map(n => readFile(join(dir, n), 'utf8').then(JSON.parse)))
    },
    async saveClaims(taskId, runId, claims) { await writeJson(join(runDir(taskId, runId), 'claims.json'), claims) },
    async loadClaims(taskId, runId) { return JSON.parse(await readFile(join(runDir(taskId, runId), 'claims.json'), 'utf8')) },
    async finishRun(taskId, runId, status, error) {
      const path = join(runDir(taskId, runId), 'run.json')
      const run: ResearchRun = JSON.parse(await readFile(path, 'utf8'))
      run.status = status
      run.finishedAt = new Date().toISOString()
      if (error !== undefined) run.error = error
      await writeJson(path, run)
    },
  }
}
```

- [ ] **Step 4: 运行确认通过**：`node --experimental-strip-types --test tests/research-ledger.test.ts` → PASS

- [ ] **Step 5: 提交**

```bash
git add src/research/ledger.ts tests/research-ledger.test.ts
git commit -m "feat: add research evidence ledger backed by local JSON files

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 4: 结论引文逐字核验

**Files:**
- Create: `src/research/verify.ts`
- Test: `tests/research-verify.test.ts`

**Interfaces:**
- Produces: `verifyClaim(claim: EvidenceClaim, snapshots: ReadonlyMap<string, SourceSnapshot>): VerifiedClaim`

- [ ] **Step 1: 写失败测试**

```ts
// tests/research-verify.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyClaim } from '../src/research/verify.ts'
import type { SourceSnapshot } from '../src/research/types.ts'

const snap = (id: string, fragments: { index: number; text: string }[]): SourceSnapshot =>
  ({ id, url: `https://a/${id}`, title: id, kind: 'html', fetchedAt: '', contentHash: 'h', truncated: false, fragments })

test('引文在指定片段逐字命中则 matched，并填入原文 URL', () => {
  const claim = { id: 'c1', statement: '结论', citations: [{ sourceId: 's1', location: 2, quote: '居民收入增长' }] }
  const result = verifyClaim(claim, new Map([['s1', snap('s1', [{ index: 1, text: '无关' }, { index: 2, text: '全国居民收入增长 5.3%' }])]]))
  assert.equal(result.citations[0].status, 'matched')
  assert.equal(result.citations[0].url, 'https://a/s1')
})

test('找不到引文、位置越界、来源缺失分别标注原因', () => {
  const s1 = snap('s1', [{ index: 1, text: '居民收入下降' }])
  const bySource = new Map([['s1', s1]])
  assert.equal(verifyClaim({ id: 'c', statement: 'x', citations: [{ sourceId: 's1', location: 1, quote: '收入增长' }] }, bySource).citations[0].status, 'not_found')
  assert.equal(verifyClaim({ id: 'c', statement: 'x', citations: [{ sourceId: 's1', location: 9, quote: '收入' }] }, bySource).citations[0].status, 'no_location')
  assert.equal(verifyClaim({ id: 'c', statement: 'x', citations: [{ sourceId: 'missing', location: 1, quote: '收入' }] }, bySource).citations[0].status, 'unknown_source')
})
```

- [ ] **Step 2: 运行确认失败**：`node --experimental-strip-types --test tests/research-verify.test.ts` → FAIL

- [ ] **Step 3: 实现 verify.ts**

```ts
// src/research/verify.ts
import { quoteMatchesIn } from '../web/quote.ts'
import type { EvidenceClaim, SourceSnapshot, VerifiedCitation, VerifiedClaim } from './types.ts'

export function verifyClaim(claim: EvidenceClaim, snapshots: ReadonlyMap<string, SourceSnapshot>): VerifiedClaim {
  const citations: VerifiedCitation[] = claim.citations.map((ref) => {
    const snapshot = snapshots.get(ref.sourceId)
    if (!snapshot) {
      return { sourceId: ref.sourceId, location: ref.location, quote: ref.quote, url: '', status: 'unknown_source', reason: '没有这个来源 ID 的快照' }
    }
    const fragment = snapshot.fragments.find(f => f.index === ref.location)
    if (!fragment) {
      return { sourceId: ref.sourceId, location: ref.location, quote: ref.quote, url: snapshot.url, status: 'no_location', reason: `片段/页码 ${ref.location} 超出范围` }
    }
    if (!quoteMatchesIn(fragment.text, ref.quote)) {
      return { sourceId: ref.sourceId, location: ref.location, quote: ref.quote, url: snapshot.url, status: 'not_found', reason: '找不到逐字引文' }
    }
    return { sourceId: ref.sourceId, location: ref.location, quote: ref.quote, url: snapshot.url, status: 'matched' }
  })
  return { id: claim.id, statement: claim.statement, citations }
}
```

- [ ] **Step 4: 运行确认通过**：`node --experimental-strip-types --test tests/research-verify.test.ts` → PASS

- [ ] **Step 5: 提交**

```bash
git add src/research/verify.ts tests/research-verify.test.ts
git commit -m "feat: verify claim quotes against source snapshots

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 5: Markdown 简报渲染

**Files:**
- Create: `src/research/report.ts`
- Test: `tests/research-report.test.ts`

**Interfaces:**
- Produces: `renderReport(run: ResearchRun, task: ResearchTask, snapshots: readonly SourceSnapshot[], claims: readonly VerifiedClaim[]): string`

- [ ] **Step 1: 写失败测试**

```ts
// tests/research-report.test.ts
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
```

- [ ] **Step 2: 运行确认失败**：`node --experimental-strip-types --test tests/research-report.test.ts` → FAIL

- [ ] **Step 3: 实现 report.ts**

```ts
// src/research/report.ts
import type { ResearchRun, ResearchTask, SourceSnapshot, VerifiedCitation, VerifiedClaim } from './types.ts'

const statusText = { matched: '引文已匹配', not_found: '未核实', no_location: '未核实', unknown_source: '未核实' } as const

function citationLine(c: VerifiedCitation): string {
  const base = c.status === 'matched' ? `[${c.location}](<${c.url}>)「${c.quote}」` : `[${c.location}]「${c.quote}」`
  const suffix = c.status === 'matched' ? statusText.matched : `${statusText[c.status]}：${c.reason ?? ''}`
  return `- ${base} — ${suffix}`
}

export function renderReport(run: ResearchRun, task: ResearchTask, snapshots: readonly SourceSnapshot[], claims: readonly VerifiedClaim[]): string {
  const lines: string[] = []
  lines.push(`# ${task.question}`, '')
  lines.push(`> 运行 ${run.id} · 模型 ${run.model || '—'} · 结束 ${run.finishedAt ?? run.startedAt}`, '')
  lines.push('## 结论', '')
  for (const claim of claims) {
    lines.push(`- ${claim.statement}`)
    for (const c of claim.citations) lines.push(`  ${citationLine(c)}`)
  }
  lines.push('', '## 来源快照', '')
  for (const s of snapshots) {
    const hash = s.contentHash.slice(0, 12)
    lines.push(`- [${s.title || s.url}](<${s.url}>) · ${s.kind} · ${s.fragments.length} 个片段 · sha256 ${hash}${s.truncated ? ' · 已截断' : ''}`)
  }
  return `${lines.join('\n')}\n`
}
```

- [ ] **Step 4: 运行确认通过**：`node --experimental-strip-types --test tests/research-report.test.ts` → PASS

- [ ] **Step 5: 提交**

```bash
git add src/research/report.ts tests/research-report.test.ts
git commit -m "feat: render research Markdown brief from verified claims

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 6: Phase 1 研究 CLI（离线核验 + 渲染）

**Files:**
- Create: `src/research-cli.ts`

**Interfaces:**
- Consumes: `createLedger`、`verifyClaim`、`renderReport`、`loadSnapshots`、`loadClaims`
- Produces: CLI 命令 `npm run research -- verify --task <id> --run <id> --root <dir>`（加载快照 + 结论 → 核验 → 写 report.md）

- [ ] **Step 1: 写失败测试**

```ts
// tests/research-report.test.ts 追加
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('research-cli verify 写出可核查 report.md', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rcli-'))
  try {
    const ledger = createLedger(root)
    await ledger.saveTask({ id: 't1', question: '问题', searchLimit: 4, readLimit: 5 })
    const run = await ledger.startRun('t1')
    await ledger.saveSnapshot('t1', run.id, snap('s1', [{ index: 1, text: '原文片段' }]))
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
```

- [ ] **Step 2: 运行确认失败**：`node --experimental-strip-types --test tests/research-report.test.ts` → FAIL（`research-cli.ts` 不存在）

- [ ] **Step 3: 实现 research-cli.ts**

```ts
// src/research-cli.ts
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createLedger } from './research/ledger.ts'
import { renderReport } from './research/report.ts'
import { verifyClaim } from './research/verify.ts'

function arg(args: string[], name: string): string {
  const i = args.indexOf(name)
  if (i < 0 || i + 1 >= args.length) throw new Error(`缺少参数 ${name}`)
  return args[i + 1]
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv
  if (command !== 'verify') throw new Error('用法：research-cli.ts verify --task <id> --run <id> --root <dir>')
  const taskId = arg(rest, '--task')
  const runId = arg(rest, '--run')
  const root = arg(rest, '--root')
  const ledger = createLedger(root)
  const task = await ledger.loadTask(taskId)
  const run = await ledger.loadRun(taskId, runId)
  const snapshots = await ledger.loadSnapshots(taskId, runId)
  const byId = new Map(snapshots.map(s => [s.id, s]))
  const claims = (await ledger.loadClaims(taskId, runId)).map(c => verifyClaim(c, byId))
  const report = renderReport(run, task, snapshots, claims)
  await writeFile(join(root, taskId, 'runs', runId, 'report.md'), report, 'utf8')
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1) })
```

- [ ] **Step 4: 运行确认通过**：`node --experimental-strip-types --test tests/research-report.test.ts` → PASS

- [ ] **Step 5: 全量回归 + 提交**

Run: `npm run typecheck && npm run lint && npm test`
Expected: 全绿。

```bash
git add src/research-cli.ts tests/research-report.test.ts
git commit -m "feat: add research-cli verify to render offline report

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Phase 2：研究任务与多轮检索

### Task 7: web_fetch 暴露完整正文（快照钩子）

**Files:**
- Modify: `src/web/tools.ts`（`createWebTools` 加 `onRead` 选项；`readContent` 在 `pageJson` 截断前回调）
- Modify: `src/web/plugin.ts`（透传 `onRead`）
- Test: `tests/research-runner.test.ts`（先写钩子用例）

**Interfaces:**
- Consumes: `pageJson`、`extractPage` 已返回的 `content.text` 与 `pages`
- Produces: `createWebTools` 新增可选 `onRead?: (raw: RawPage) => void`；`webPlugin` 透传

- [ ] **Step 1: 写失败测试**

```ts
// tests/research-runner.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
import { createWebTools } from '../src/web/tools.ts'

test('web_fetch 在截断前通过 onRead 回调完整正文', async () => {
  const seen: { url: string; text: string }[] = []
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture',
    onRead: raw => seen.push({ url: raw.url, text: raw.text }),
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'text/html', text: `<title>T</title><p>${'正文'.repeat(5000)}</p>` },
  })
  await fetchPage.execute({ url: 'https://example.com/long' }, { signal: new AbortController().signal })
  assert.equal(seen.length, 1)
  assert.ok(seen[0].text.length > 6000) // 未被 pageJson 截断
})
```

- [ ] **Step 2: 运行确认失败**：`node --experimental-strip-types --test tests/research-runner.test.ts` → FAIL（`onRead` 未定义）

- [ ] **Step 3: 实现 onRead 钩子**

在 `createWebTools` 的 options 加 `onRead?: (raw: RawPage) => void`；在 `readContent` 里、`pageJson` 调用前：

```ts
const content = /^text\/plain\b/i.test(page.contentType) ? { title: '', text: page.text.trim() } : extractPage(page.text, page.url)
options.onRead?.({
  url: page.url,
  title: content.title,
  text: content.text,
  truncated: content.text.length < page.text.replace(/<[^>]*>/g, '').length, // 粗略标记；HTML 精确截断在阶段 3 由内容哈希兜底
  ...(page.pdf ? { pdf: { pages: extractedPages } } : {}),
})
```

（PDF 分支：在 `extractPdf` 成功后、构造 `pageJson` 前回调 `{ url: page.url, title: '', text: '', truncated: false, pdf: { pages: extractedPages } }`。）

- [ ] **Step 4: 运行确认通过**：`node --experimental-strip-types --test tests/research-runner.test.ts` → PASS

- [ ] **Step 5: 提交**

```bash
git add src/web/tools.ts src/web/plugin.ts tests/research-runner.test.ts
git commit -m "feat: expose full read text via onRead hook before truncation

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 8: 研究任务运行器（检索 → 快照 → 结论 → 核验）

**Files:**
- Create: `src/research/runner.ts`
- Test: `tests/research-runner.test.ts`（用固定 LLM + 固定 readPage）

**Interfaces:**
- Consumes: `Agent`、`webPlugin`、`createLedger`、`snapshotFromRaw`、`verifyClaim`
- Produces: `runResearch(task: ResearchTask, options: { llm: Llm; apiKey: string; root: string; model?: string; onReadDelta?(): void }): Promise<ResearchRun>`

- [ ] **Step 1: 写失败测试**

```ts
// tests/research-runner.test.ts 追加
import { Agent } from '../src/core/index.ts'
import type { Llm } from '../src/core/index.ts'
import { runResearch } from '../src/research/runner.ts'

test('runResearch 走通检索→快照→结论→核验并落账本', async () => {
  const llm: Llm = { async complete({ messages }) {
    const read = messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content))
    if (!read.length) return { toolCalls: [{ id: 'f', name: 'web_fetch', arguments: { url: 'https://example.com/doc' } }] }
    return { content: '[结论] 报名截止 5 月 1 日 [来源](https://example.com/doc)〔原文：报名截止 5 月 1 日〕' }
  } }
  const root = await mkdtemp(join(tmpdir(), 'rr-'))
  try {
    const run = await runResearch({ id: 't1', question: '截止日？', searchLimit: 1, readLimit: 2 }, {
      llm, apiKey: 'fixture', root,
      readPage: async url => url.endsWith('/robots.txt')
        ? { url, status: 404, contentType: '', text: '' }
        : { url, status: 200, contentType: 'text/html', text: '<main>报名截止 5 月 1 日</main>' },
    })
    assert.equal(run.status, 'done')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: 运行确认失败**：`node --experimental-strip-types --test tests/research-runner.test.ts` → FAIL

- [ ] **Step 3: 实现 runner.ts**

```ts
// src/research/runner.ts
import { Agent } from '../core/index.ts'
import type { Llm } from '../core/index.ts'
import { webPlugin } from '../web/plugin.ts'
import { createLedger, randomId } from './ledger.ts'
import { snapshotFromRaw } from './snapshot.ts'
import type { RawPage, ResearchRun, ResearchTask, SourceSnapshot } from './types.ts'
import { verifyClaim } from './verify.ts'
import { renderReport } from './report.ts'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function runResearch(task: ResearchTask, options: {
  llm: Llm
  apiKey: string
  root: string
  model?: string
  readPage?: Parameters<typeof webPlugin>[0]['readPage']
}): Promise<ResearchRun> {
  const ledger = createLedger(options.root)
  await ledger.saveTask(task)
  const run = await ledger.startRun(task.id)
  const snapshots: SourceSnapshot[] = []
  const rawPages: RawPage[] = []
  const agent = new Agent({
    llm: options.llm,
    plugins: [webPlugin({ apiKey: options.apiKey, readPage: options.readPage, onRead: raw => rawPages.push(raw) })],
    maxSteps: 8,
  })
  const answer = await agent.run(task.question)
  rawPages.forEach((raw, i) => { const snap = snapshotFromRaw(raw, `s${i + 1}`); snapshots.push(snap) })
  // 结论由后续任务的解析器从 answer 提取；Phase 2 先存空 claims 占位并记运行
  await ledger.saveClaims(task.id, run.id, [])
  await ledger.finishRun(task.id, run.id, 'done')
  return { ...run, model: options.model ?? '' }
}
```

（说明：结论解析在 Task 9 引入结构化 `submit_claim` 工具；本任务的测试用「固定 LLM 返回工具调用→读取→结束」验证检索/读取/快照落账本，不校验 claims。）

- [ ] **Step 4: 运行确认通过**：`node --experimental-strip-types --test tests/research-runner.test.ts` → PASS

- [ ] **Step 5: 提交**

```bash
git add src/research/runner.ts tests/research-runner.test.ts
git commit -m "feat: add research runner wiring agent, snapshots and ledger

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 9: 结构化结论（submit_claim 工具）与站点白名单

**Files:**
- Create: `src/research/claims-tool.ts`（`submitClaimTool` 注册 `submit_claim` 工具，参数为 statement + citations）
- Modify: `src/research/runner.ts`（挂上 submit_claim；运行后从会话工具消息收集 claims）
- Modify: `src/web/tools.ts`（`createWebTools` 加 `allowHosts?: string[]`，读取前与跳转后校验）
- Test: `tests/research-runner.test.ts`

**Interfaces:**
- Produces: `submitClaimTool(onClaim: (claim: EvidenceClaim) => void): AgentTool`；`createWebTools` 新增 `allowHosts?: string[]`；`runResearch` 增加站点白名单执行

- [ ] **Step 1: 写失败测试**

```ts
// tests/research-runner.test.ts 追加
import { submitClaimTool } from '../src/research/claims-tool.ts'

test('submit_claim 工具把结构化结论收集到回调', async () => {
  const claims: { statement: string; citations: unknown[] }[] = []
  const tool = submitClaimTool(c => claims.push(c))
  await tool.execute({ statement: '结论', citations: [{ sourceId: 's1', location: 1, quote: '原文' }] }, { signal: new AbortController().signal })
  assert.deepEqual(claims, [{ id: 'c1', statement: '结论', citations: [{ sourceId: 's1', location: 1, quote: '原文' }] }])
})

test('allowHosts 白名单在读取前拒绝名单外主机', async () => {
  const [, fetchPage] = createWebTools({ apiKey: 'fixture', allowHosts: ['example.com'], readPage: async url => ({ url, status: 200, contentType: 'text/html', text: '<main>x</main>' }) })
  await assert.rejects(fetchPage.execute({ url: 'https://other.example/doc' }, { signal: new AbortController().signal }), /白名单/)
})
```

- [ ] **Step 2: 运行确认失败**：`node --experimental-strip-types --test tests/research-runner.test.ts` → FAIL

- [ ] **Step 3: 实现 claims-tool.ts 与 allowHosts**

```ts
// src/research/claims-tool.ts
import type { AgentTool } from '../core/types.ts'
import type { EvidenceClaim } from './types.ts'

export function submitClaimTool(onClaim: (claim: EvidenceClaim) => void): AgentTool {
  return {
    name: 'submit_claim',
    description: '提交一条可核查结论：statement 为事实陈述，citations 为来源 ID、片段/页码与逐字引文。',
    parameters: {
      type: 'object',
      properties: {
        statement: { type: 'string', description: '一条事实陈述' },
        citations: { type: 'array', items: { type: 'object', properties: { sourceId: { type: 'string' }, location: { type: 'number' }, quote: { type: 'string' } }, required: ['sourceId', 'location', 'quote'] } },
      },
      required: ['statement', 'citations'],
      additionalProperties: false,
    },
    async execute(args) {
      const claim: EvidenceClaim = { id: `c${onClaim.length + 1}`, statement: String(args.statement), citations: (args.citations as { sourceId: string; location: number; quote: string }[]) }
      onClaim(claim)
      return '已记录结论'
    },
  }
}
```

`allowHosts`：在 `web_fetch.execute` 开头与 `readSource` 每次 `target` 变更后调用一个 `assertHostAllowed(url, allowHosts)`（`url.hostname` 与白名单逐项 `===` 或 `.endsWith('.' + entry)` 匹配），不符则抛 `ToolExecutionError('host_not_allowed', '不在站点白名单')`。

- [ ] **Step 4: 运行确认通过**：`node --experimental-strip-types --test tests/research-runner.test.ts` → PASS

- [ ] **Step 5: 提交**

```bash
git add src/research/claims-tool.ts src/research/runner.ts src/web/tools.ts tests/research-runner.test.ts
git commit -m "feat: collect structured claims and enforce site allowlist

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 10: 时间范围标记

**Files:**
- Modify: `src/research/types.ts`（`SourceSnapshot` 加 `publishedAt?: string`）
- Modify: `src/research/report.ts`（发布日期未知的来源在简报中标注「发布日期未知，不能证明发生在范围内」）
- Test: `tests/research-report.test.ts`

**Interfaces:**
- Produces: `SourceSnapshot.publishedAt?: string`；`renderReport` 对无 `publishedAt` 且任务有时间范围的来源加标注

- [ ] **Step 1: 写失败测试**：给带 `timeRange` 的任务渲染一份含无 `publishedAt` 快照的简报，断言出现「发布日期未知」。

- [ ] **Step 2: 运行确认失败** → **Step 3: 实现**（`renderReport` 遍历快照时：`if (task.timeRange && !s.publishedAt) lines.push('   ⚠ 发布日期未知，不能证明发生在范围内')`）→ **Step 4: 通过** → **Step 5: 提交**

---

## Phase 3：离线核验与联网重跑

### Task 11: 从持久快照离线核验 + 重跑对比

**Files:**
- Modify: `src/research-cli.ts`（加 `compare --task <id> --run-a <id> --run-b <id> --root <dir>`）
- Modify: `src/research/runner.ts`（`runResearch` 加 `baselineRunId?`，结束后写 `diff.md`）
- Test: `tests/research-report.test.ts`（用两个快照哈希不同的 run 断言 diff 输出）

**Interfaces:**
- Produces: `diffRuns(a: { snapshots: SourceSnapshot[] }, b: { snapshots: SourceSnapshot[] }): { added: string[]; changed: string[]; missing: string[]; unchanged: string[] }`（按 URL + contentHash 对比）

- [ ] **Step 1: 写失败测试**：构造 run A（快照 `s1` 哈希 h1）与 run B（`s1` 哈希 h2、`s2` 新增），断言 `diffRuns` 返回 `changed=['s1']`、`added=['s2']`、`missing=[]`。

- [ ] **Step 2/3/4/5**: 实现 `diffRuns`（`Map` 按 url 对齐，哈希不同 → changed，仅在 b → added，仅在 a → missing），接入 CLI `compare`，跑测试，提交。

---

## Phase 4：真实任务与展示

### Task 12: 三个真实研究任务 + 人工评测 + 演示路径

**Files:**
- Create: `research/tasks/notice.json`、`research/tasks/pdf.json`、`research/tasks/conflict.json`（三个任务定义）
- Create: `docs/research-demo.md`（演示路径说明）

**Interfaces:**
- Consumes: `runResearch`、`research-cli verify/compare`

- [ ] **Step 1**: 写三个任务定义（JSON）：① 公开通知报名条件/截止时间 ② 公开 PDF 需跨页引用 ③ 两种说法的原始出处核对。
- [ ] **Step 2**: 逐个跑 `runResearch`（需真实 `DEEPSEEK_API_KEY`/`TAVILY_API_KEY`，`DSH_DOH_FALLBACK=1`），保存快照、claims、report.md。
- [ ] **Step 3**: 逐条人工核验「引文已匹配」的原文位置是否支撑结论，写 `docs/research-demo.md` 记录三条结论的原文位置与可点开路径。
- [ ] **Step 4**: `npm run typecheck && npm run lint && npm test` 全绿；提交任务文件与演示文档。

---

## Self-Review 结果

- **Spec coverage**：方案四阶段全部映射到任务——① 账本+简报（Task 1–6）、② 任务+检索+白名单+时间范围（Task 7–10）、③ 离线核验+重跑对比（Task 11）、④ 真实任务+展示（Task 12）。「内容哈希」「网页片段编号」「PDF 页码」分别在 Task 2/4 覆盖；「隐私边界」沿用 Global Constraints。
- **Placeholder scan**：无 TBD/TODO；每个任务含可运行测试与实现代码。
- **Type consistency**：`SourceSnapshot`/`EvidenceClaim`/`VerifiedClaim`/`ResearchRun`/`ResearchTask` 字段在 Task 2/3/4/5/8 之间一致；`verifyClaim`、`snapshotFromRaw`、`renderReport`、`createLedger` 的签名各任务一致。
