import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const executable = fileURLToPath(new URL('../src/harness-bench.ts', import.meta.url))
const modelAddress = 'https://runner.example/model/v1'
const modelKey = 'test-platform-bearer-secret'
const searchKey = 'test-search-service-secret'
const attachment = 'https://assets.example/chart.png?sig=temporary-token'
const markerText = '<hb_result>示例</hb_result>'
const prompt = `  查找“示例资料”\n![附件 1](${attachment})\n  `

test('Runner 从其他目录启动终端入口，执行搜索并提交脱敏的答案和 JSONL', async (testContext) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-bench-'))
  testContext.after(() => rm(directory, { recursive: true, force: true }))
  const hook = join(directory, 'mock-fetch.mjs')
  await writeFile(hook, `
    import assert from 'node:assert/strict'
    let modelCalls = 0
    globalThis.fetch = async (url, init) => {
      assert.equal(init.method, 'POST')
      const body = JSON.parse(init.body)
      if (url === 'https://api.tavily.com/search') {
        assert.equal(init.headers.Authorization, 'Bearer ' + ${JSON.stringify(searchKey)})
        assert.equal(body.query, '示例资料')
        return Response.json({ results: [{ title: '示例', url: 'https://example.com/docs', content: '测试摘要' }] })
      }
      assert.equal(url, ${JSON.stringify(modelAddress + '/chat/completions')})
      assert.equal(init.headers.Authorization, 'Bearer ' + ${JSON.stringify(modelKey)})
      assert.equal(body.messages.find(message => message.role === 'user').content, ${JSON.stringify(prompt)})
      assert.equal('model' in body, false)
      if (++modelCalls === 1) {
        assert.ok(body.tools.some(tool => tool.function.name === 'web_search'))
        return Response.json({ choices: [{ message: { tool_calls: [{ id: 'call-1', function: {
          name: 'web_search', arguments: JSON.stringify({ query: '示例资料' }),
        } }] } }] })
      }
      assert.match(body.messages.at(-1).content, /测试摘要/)
      return Response.json({ choices: [{ message: { content: ${JSON.stringify(`测试答案 ${modelKey} ${searchKey} ${attachment} ${markerText}`)} } }] })
    }
  `)
  const diagnosticsPath = join(directory, 'diagnostics.jsonl')
  const run = () => spawnSync(executable, ['--baseurl', modelAddress, '--key', modelKey, 'prompt', prompt], {
    cwd: directory, encoding: 'utf8', timeout: 5000,
    env: {
      ...process.env, TAVILY_API_KEY: searchKey, NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`,
      DSH_BENCH_DIAGNOSTICS: diagnosticsPath,
    },
  })
  const done = run()
  assert.ifError(done.error)
  assert.equal(done.status, 0, done.stderr)
  const diagnostic = await readFile(diagnosticsPath, 'utf8')
  assert.equal(done.stderr, '[dsh-bench] ' + diagnostic)
  const stats = JSON.parse(diagnostic)
  assert.equal(stats.status, 'answered')
  assert.equal(stats.search, 1)
  assert.equal(stats.read, 0)
  assert.equal(stats.successfulReads, 0)
  assert.equal(stats.webUsage.readAttempts, 0)
  assert.equal(stats.webUsage.usableReadRate, null)
  assert.equal(stats.truncated, false)
  assert.equal(stats.review, 'not_needed')
  assert.equal(stats.modelCalls, 2)
  assert.deepEqual(stats.readErrorCodes, [])
  assert.ok(stats.answerBytes > 0)
  assert.ok(stats.traceBytes > 0)
  assert.deepEqual(done.stdout.match(/<\/?hb_result>/g), ['<hb_result>', '</hb_result>'])
  const envelope = /^<hb_result>\s*([\s\S]*?)\s*<\/hb_result>\s*$/.exec(done.stdout)
  assert.ok(envelope, 'stdout 应包含新版 Runner 要求的结果标记')
  const result = JSON.parse(envelope[1])
  assert.match(result.answer, /测试答案/)
  assert.ok(result.answer.includes(markerText))
  assert.deepEqual(result.outputs, [])
  assert.equal(dirname(result.trace), await realpath(directory))
  assert.match(basename(result.trace), /^dsh-bench-trace-[a-f0-9-]{36}\.jsonl$/)
  const next = run()
  assert.equal(next.status, 0, next.stderr)
  const second = JSON.parse(next.stdout.split('<hb_result>')[1].split('</hb_result>')[0])
  assert.notEqual(second.trace, result.trace)
  assert.ok((await readFile(second.trace, 'utf8')).trim())
  const jsonl = await readFile(result.trace, 'utf8')
  for (const sensitive of [modelKey, searchKey, attachment, 'temporary-token']) {
    assert.ok(!done.stdout.includes(sensitive))
    assert.ok(!jsonl.includes(sensitive))
    assert.ok(!diagnostic.includes(sensitive))
  }
  const trace = jsonl.trimEnd().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(trace.map(row => row.role), ['user', 'assistant', 'tool', 'assistant'])
  assert.deepEqual(trace.map(row => row.seq), [0, 1, 2, 3])
  assert.equal(trace[0].content, '  查找“示例资料”\n[附件 1]\n  ')
  assert.equal(trace[2].name, 'web_search')
  assert.deepEqual(trace[2].arguments, { query: '示例资料' })
  assert.match(trace[2].result, /测试摘要/)
})

test('Runner 入口拒绝不安全的模型地址，失败不生成提交结果', async (testContext) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-bench-invalid-'))
  testContext.after(() => rm(directory, { recursive: true, force: true }))
  const failed = spawnSync(executable, ['--baseurl', 'http://runner.example/v1', '--key', modelKey, 'prompt', prompt], {
    cwd: directory, encoding: 'utf8', timeout: 5000,
  })
  assert.ifError(failed.error)
  assert.equal(failed.status, 1)
  assert.equal(failed.stdout, '')
  assert.match(failed.stderr, /HTTPS/)
  assert.ok(!failed.stderr.includes(modelKey))
  assert.deepEqual(await readdir(directory), [])
})
