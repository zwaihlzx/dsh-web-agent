import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWebTools } from '../src/web/tools.ts'
import { runResearch } from '../src/research/runner.ts'
import { createLedger } from '../src/research/ledger.ts'
import { submitClaimTool } from '../src/research/claims-tool.ts'
import { snapshotFromRaw } from '../src/research/snapshot.ts'
import { OpenAICompatibleLlm } from '../src/core/index.ts'
import type { Llm } from '../src/core/index.ts'

test('web_fetch 在截断前通过 onRead 回调完整正文', async () => {
  const seen: { url: string; text: string }[] = []
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture',
    onRead(raw) { seen.push({ url: raw.url, text: raw.text }) },
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'text/html', text: `<title>T</title><p>${'正文'.repeat(5000)}</p>` },
  })
  await fetchPage.execute({ url: 'https://example.com/long' }, { signal: new AbortController().signal })
  assert.equal(seen.length, 1)
  assert.ok(seen[0].text.length > 6000) // 未被 pageJson 截断
})

test('研究读取以编号片段保留关键正文，普通读取对超长页截断', async () => {
  const raw = '关键正文。\n\n' + '前言'.repeat(7000)
  const options = {
    apiKey: 'fixture',
    readPage: async (url: string) => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'text/plain', text: raw },
  }
  const [, ordinary] = createWebTools(options)
  const [, research] = createWebTools({
    ...options,
    onRead(page) {
      const snapshot = snapshotFromRaw(page, 's1')
      return { sourceId: snapshot.id, fragments: snapshot.fragments }
    },
  })
  const args = { url: 'https://example.com/long' }
  const context = { signal: new AbortController().signal }
  const normalResult = JSON.parse(await ordinary.execute(args, context))
  const researchResult = JSON.parse(await research.execute(args, context))
  assert.equal(normalResult.truncated, true)
  assert.match(researchResult.text, /\[片段 1\]\n关键正文/)
  assert.match(researchResult.text, /\[片段 2\]/)
})

test('模型收到错引反馈后修正结论，简报可离线重建', async () => {
  const llm: Llm = { async complete({ messages }) {
    const output = messages.filter(m => m.role === 'tool')
    if (!output.length) return { toolCalls: [{ id: 'f', name: 'web_fetch', arguments: { url: 'https://example.com/doc' } }] }
    if (output.length === 1 || output.length === 2) {
      const read = JSON.parse(output[0].content)
      assert.match(read.sourceId, /^s[1-9]/)
      assert.equal(read.truncated, true)
      assert.doesNotMatch(read.text, /完整快照尾部/)
      const [, location, quote] = /\[片段 (\d+)\]\n(报名尚未开放。)/.exec(read.text)!
      const firstAttempt = output.length === 1
      if (!firstAttempt) assert.match(output[1].content, /s1 片段 1.*找不到逐字引文/)
      const claim = {
        statement: firstAttempt ? '报名开放' : '报名尚未开放',
        citations: [{ sourceId: read.sourceId, location: Number(location), quote: firstAttempt ? '报名开放。' : quote }],
      }
      return { toolCalls: [{ id: firstAttempt ? 'bad' : 'good', name: 'submit_claim', arguments: claim }] }
    }
    assert.match(output[2].content, /已记录/)
    return { content: '报名尚未开放。' }
  } }
  const root = await mkdtemp(join(tmpdir(), 'rr-'))
  try {
    const run = await runResearch({ id: 't1', question: '截止日？', searchLimit: 1, readLimit: 2 }, {
      llm, apiKey: 'fixture', root, model: 'fixture-model',
      readPage: async url => url.endsWith('/robots.txt')
        ? { url, status: 404, contentType: '', text: '' }
        : { url, status: 200, contentType: 'text/html', text: '<main>报名尚未开放。\n\n' + '背景'.repeat(7000) + '完整快照尾部</main>' },
    })
    assert.equal(run.status, 'done')
    assert.equal(run.model, 'fixture-model')
    assert.equal(run.webUsage?.readAttempts, 1)
    assert.equal(run.webUsage?.usableReads, 1)
    assert.equal(run.webUsage?.transportSuccess, 1)
    const ledger = createLedger(root)
    const [snap] = await ledger.loadSnapshots('t1', run.id)
    const claims = await ledger.loadClaims('t1', run.id)
    assert.equal(claims.length, 1)
    const [claim] = claims
    assert.equal(claim.statement, '报名尚未开放')
    assert.equal(snap.previewTruncated, true)
    assert.match(snap.fragments.at(-1)!.text, /完整快照尾部$/)
    assert.equal(claim.citations[0].sourceId, snap.id)
    assert.equal(snap.url, 'https://example.com/doc')
    const runDir = join(root, 't1', 'runs', run.id)
    assert.equal(await readFile(join(runDir, 'answer.md'), 'utf8'), '报名尚未开放。\n')
    const reportPath = join(runDir, 'report.md')
    const report = await readFile(reportPath, 'utf8')
    assert.match(report, /引文已匹配/)
    assert.match(report, /模型预览已截断/)
    const cli = fileURLToPath(new URL('../src/research-cli.ts', import.meta.url))
    execFileSync(process.execPath, [cli, 'verify', '--task', 't1', '--run', run.id, '--root', root], {
      env: {}, stdio: 'pipe',
    })
    assert.equal(await readFile(reportPath, 'utf8'), report)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('同址公告保留正文变更，连续相同的版本复用快照', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rr-versions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const url = 'https://example.com/notice'
  const versions = ['旧版公告。', '新版公告。', '新版公告。', '旧版公告。']
  let reads = 0
  const run = await runResearch({ id: 'notice', question: '比较公告版本', searchLimit: 0, readLimit: versions.length }, {
    root, apiKey: 'fixture',
    readPage: async address => address.endsWith('/robots.txt')
      ? { url: address, status: 404, contentType: '', text: '' }
      : { url: address, status: 200, contentType: 'text/plain', text: versions[reads++] },
    llm: { async complete({ messages }) {
      const results = messages.filter(message => message.role === 'tool')
      if (!results.length) return { toolCalls: versions.map((_, index) => ({
        id: `read-${index}`, name: 'web_fetch', arguments: { url },
      })) }
      if (results.length === versions.length) {
        const reads = results.map(result => JSON.parse(result.content))
        assert.deepEqual(reads.map(read => read.sourceId), ['s1', 's2', 's2', 's3'])
        assert.deepEqual(reads.map(read => read.text), versions.map(text => `[片段 1]\n${text}`))
        return { toolCalls: [{ id: 'claim', name: 'submit_claim', arguments: {
          statement: '同一公告曾出现两种正文',
          citations: [{ sourceId: 's1', location: 1, quote: versions[0] }, { sourceId: 's2', location: 1, quote: versions[1] }],
        } }] }
      }
      return { content: '两版均可核对。' }
    } },
  })
  const snapshots = await createLedger(root).loadSnapshots('notice', run.id)
  assert.deepEqual(snapshots.map(snapshot => snapshot.fragments[0].text), [versions[0], versions[1], versions[3]])
  const reportPath = join(root, 'notice', 'runs', run.id, 'report.md')
  const report = await readFile(reportPath, 'utf8')
  assert.match(report, /s1 片段 1.*旧版公告。.*引文已匹配/)
  assert.match(report, /s2 片段 1.*新版公告。.*引文已匹配/)
  assert.match(report, /s2 .*读取于 \d{4}-\d{2}-\d{2}T/)
  const cli = fileURLToPath(new URL('../src/research-cli.ts', import.meta.url))
  execFileSync(process.execPath, [cli, 'verify', '--task', 'notice', '--run', run.id, '--root', root], {
    env: {}, stdio: 'pipe',
  })
  assert.equal(await readFile(reportPath, 'utf8'), report)
})

test('研究渲染正文生成 sourceId，保存完整快照并离线重建报告', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rr-render-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const url = 'https://example.com/notice'
  const quote = '报名截止于 6 月 8 日。'
  const run = await runResearch({ id: 'rendered-notice', question: '报名截止日？', searchLimit: 0, readLimit: 1 }, {
    root, apiKey: 'fixture',
    readPage: async address => address.endsWith('/robots.txt')
      ? { url: address, status: 404, contentType: '', text: '' }
      : { url: address, status: 200, contentType: 'text/html', text: '<title>壳</title>' },
    renderer: { allowHosts: ['example.com'], fetch: async () => new Response(
      `Title: 报名公告\nURL Source: ${url}\n\nMarkdown Content:\n${quote}\n\n${'背景'.repeat(7000)}完整快照尾部`,
    ) },
    llm: { async complete({ messages }) {
      const results = messages.filter(message => message.role === 'tool')
      if (!results.length) return { toolCalls: [{ id: 'read', name: 'web_fetch', arguments: { url } }] }
      if (results.length === 1) {
        const result = JSON.parse(results[0].content)
        assert.equal(result.sourceId, 's1')
        assert.equal(result.rendered, true)
        assert.equal(result.truncated, true)
        assert.doesNotMatch(result.text, /完整快照尾部/)
        return { toolCalls: [{ id: 'claim', name: 'submit_claim', arguments: {
          statement: quote, citations: [{ sourceId: result.sourceId, location: 1, quote }],
        } }] }
      }
      return { content: quote }
    } },
  })
  assert.equal(run.status, 'done')
  const [snapshot] = await createLedger(root).loadSnapshots(run.taskId, run.id)
  assert.equal(snapshot.rendered, true)
  assert.equal(snapshot.url, url)
  assert.match(snapshot.fragments.at(-1)!.text, /完整快照尾部$/)
  const reportPath = join(root, run.taskId, 'runs', run.id, 'report.md')
  const report = await readFile(reportPath, 'utf8')
  assert.match(report, /引文已匹配/)
  assert.match(report, /渲染取得/)
  const cli = fileURLToPath(new URL('../src/research-cli.ts', import.meta.url))
  execFileSync(process.execPath, [cli, 'verify', '--task', run.taskId, '--run', run.id, '--root', root], {
    env: {}, stdio: 'pipe',
  })
  assert.equal(await readFile(reportPath, 'utf8'), report)
})

test('submit_claim 工具把结构化结论收集到回调', async () => {
  const claims: { id: string; statement: string; citations: unknown[] }[] = []
  const snap = snapshotFromRaw({ url: 'https://example.com/doc', title: '', text: '原文' }, 's1')
  const tool = submitClaimTool(new Map([[snap.id, snap]]), c => claims.push(c))
  await tool.execute({ statement: '结论', citations: [{ sourceId: 's1', location: 1, quote: '原文' }] }, { signal: new AbortController().signal })
  assert.deepEqual(claims, [{ id: 'c1', statement: '结论', citations: [{ sourceId: 's1', location: 1, quote: '原文' }], basis: 'quoted' }])
})

test('allowHosts 白名单在读取前拒绝名单外主机', async () => {
  const [, fetchPage] = createWebTools({ apiKey: 'fixture', allowHosts: ['example.com'], readPage: async url => ({ url, status: 200, contentType: 'text/html', text: '<main>x</main>' }) })
  await assert.rejects(fetchPage.execute({ url: 'https://other.example/doc' }, { signal: new AbortController().signal }), /白名单/)
})

test('allowHosts 白名单在跳转后同样拒绝名单外目标', async () => {
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture', allowHosts: ['example.com'],
    readPage: async (url) => {
      if (url === 'https://example.com/doc') return { url: 'https://evil.example/x', status: 302, contentType: '', text: '' }
      return { url, status: 200, contentType: 'text/html', text: '<main>x</main>' }
    },
  })
  await assert.rejects(fetchPage.execute({ url: 'https://example.com/doc' }, { signal: new AbortController().signal }), /白名单/)
})

test('研究任务预算限制实际搜索和正文读取', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rr-limits-'))
  let searches = 0
  let reads = 0
  try {
    const run = await runResearch({ id: 'budget', question: '报名', searchLimit: 1, readLimit: 1 }, {
      root, apiKey: 'fixture',
      llm: { async complete({ messages }) {
        const results = messages.filter(message => message.role === 'tool')
        if (results.length) {
          assert.match(results[1].content, /搜索次数已达上限 1/)
          assert.match(results[3].content, /网页读取次数已达上限 1/)
          return { content: '证据不足。' }
        }
        return { toolCalls: [
          { id: 's1', name: 'web_search', arguments: { query: '首次' } },
          { id: 's2', name: 'web_search', arguments: { query: '超限' } },
          { id: 'r1', name: 'web_fetch', arguments: { url: 'https://example.com/1' } },
          { id: 'r2', name: 'web_fetch', arguments: { url: 'https://example.com/2' } },
        ] }
      } },
      searchFetch: async () => { searches++; return Response.json({ results: [] }) },
      readPage: async (url) => {
        if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
        reads++
        return { url, status: 200, contentType: 'text/plain', text: '报名尚未开放。' }
      },
    })
    assert.deepEqual([searches, reads], [1, 1])
    assert.equal(run.fetches[1].code, 'read_limit')
    assert.match(await readFile(join(root, 'budget', 'runs', run.id, 'report.md'), 'utf8'), /证据不足/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('模型出错后，账本保存失败状态和任务配置', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rr-error-'))
  try {
    await assert.rejects(runResearch({ id: 'failed', question: '报名', searchLimit: 1, readLimit: 1 }, {
      root, apiKey: 'fixture', model: 'test-model',
      llm: { async complete() { throw new Error('模型测试失败') } },
    }), /模型测试失败/)
    const [id] = await readdir(join(root, 'failed', 'runs'))
    const run = await createLedger(root).loadRun('failed', id)
    assert.equal(run.status, 'failed')
    assert.equal(run.model, 'test-model')
    assert.equal(run.task?.question, '报名')
    assert.equal(run.error, '模型测试失败')
    assert.ok(run.finishedAt)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('研究回答被截断且没有正文时保留快照和结论，运行标为失败', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rr-truncated-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const url = 'https://example.com/notice'
  const replies = [
    { toolCalls: [{ id: 'f', name: 'web_fetch', arguments: { url } }] },
    { toolCalls: [{ id: 'c', name: 'submit_claim', arguments: {
      statement: '报名尚未开放', citations: [{ sourceId: 's1', location: 1, quote: '报名尚未开放。' }],
    } }] },
    { content: '', finishReason: 'length' },
  ]
  await assert.rejects(runResearch({ id: 'truncated', question: '报名', searchLimit: 0, readLimit: 1 }, {
    root, apiKey: 'fixture',
    llm: { async complete() { return replies.shift()! } },
    readPage: async address => address.endsWith('/robots.txt')
      ? { url: address, status: 404, contentType: '', text: '' }
      : { url: address, status: 200, contentType: 'text/plain', text: '报名尚未开放。' },
  }), /达到长度上限，未生成最终回答/)
  const ledger = createLedger(root)
  const [id] = await readdir(join(root, 'truncated', 'runs'))
  const run = await ledger.loadRun('truncated', id)
  assert.equal(run.status, 'failed')
  assert.match(run.error!, /未生成最终回答/)
  assert.equal((await ledger.loadSnapshots('truncated', id)).length, 1)
  assert.equal((await ledger.loadClaims('truncated', id)).length, 1)
  assert.equal(replies.length, 0)
})

for (const scenario of ['corrected', 'invalid-again', 'budget-exhausted'] as const) {
  test(`研究模式处理格式错误的工具参数 (${scenario})`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'rr-malformed-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const url = 'https://example.com/notice'
    const call = (name: string, args: string) => ({
      id: name, type: 'function', function: { name, arguments: args },
    })
    const badClaim = call('submit_claim', '{"citations":')
    const goodClaim = call('submit_claim', JSON.stringify({
      statement: '报名尚未开放', citations: [{ sourceId: 's1', location: 1, quote: '报名尚未开放。' }],
    }))
    const responses = [
      { tool_calls: [call('web_fetch', JSON.stringify({ url }))] },
      ...(scenario === 'budget-exhausted' ? [{ tool_calls: [call('web_search', '{"query":"公告"}')] }] : []),
      { tool_calls: [badClaim] },
      ...(scenario === 'corrected' ? [{ tool_calls: [goodClaim] }, { content: '报名尚未开放。' }]
        : scenario === 'invalid-again' ? [{ tool_calls: [badClaim] }] : []),
    ]
    const requests: { messages: { role: string; content: string }[]; tools?: unknown[] }[] = []
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(init.body as string))
      assert.ok(responses.length, '模型调用不可超过用例预算')
      return Response.json({ choices: [{ message: responses.shift() }] })
    })
    let reads = 0
    const task = { id: 'malformed', question: '报名', searchLimit: 0, readLimit: 1 }
    const run = runResearch(task, {
      root, apiKey: 'fixture', llm: new OpenAICompatibleLlm({ apiKey: 'fixture' }),
      readPage: async (address) => {
        if (address.endsWith('/robots.txt')) return { url: address, status: 404, contentType: '', text: '' }
        reads++
        return { url: address, status: 200, contentType: 'text/plain', text: '报名尚未开放。' }
      },
    })
    if (scenario === 'corrected') {
      const finished = await run
      assert.equal(finished.status, 'done')
      assert.match(await readFile(join(root, task.id, 'runs', finished.id, 'report.md'), 'utf8'), /引文已匹配/)
      assert.equal(requests[3].tools, undefined)
    } else {
      await assert.rejects(run, /无法解析的工具参数：submit_claim/)
      const [id] = await readdir(join(root, task.id, 'runs'))
      assert.equal((await createLedger(root).loadRun(task.id, id)).status, 'failed')
    }
    assert.equal(responses.length, 0)
    assert.equal(reads, 1)
    const correction = requests[2].messages.at(-1)!
    if (scenario === 'budget-exhausted') assert.equal(correction.role, 'tool')
    else {
      assert.equal(correction.role, 'user')
      assert.match(correction.content, /重新调用 submit_claim/)
      assert.ok(requests[2].messages.some(message => message.role === 'tool' && message.content.includes('报名尚未开放')))
    }
  })
}
