import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chat, formatToolTrace } from '../src/chat.ts'
import { Agent, Session } from '../src/core/index.ts'
import type { Llm, Message, SessionEvent } from '../src/core/index.ts'
import { createSessionRecord, loadSessionRecord } from '../src/core/session/store.ts'

function capture() {
  let text = ''
  return {
    output: new Writable({ write(chunk, _encoding, done) { text += chunk.toString(); done() } }),
    text: () => text,
  }
}

test('聊天复用历史，每轮搜索四次、读取五次的预算独立', async () => {
  let searches = 0
  let pages = 0
  const llm: Llm = { async complete({ messages }) {
    const lastUser = messages.findLastIndex(m => m.role === 'user')
    if (messages.at(-1)?.role === 'user') {
      if (lastUser > 1) assert(messages.some(m => m.content === '第一轮回答'))
      return { toolCalls: [
        ...Array.from({ length: 4 }, (_, i) => ({ id: `s${lastUser}-${i}`, name: 'web_search', arguments: { query: `Agent-${lastUser}-${i}` } })),
        ...Array.from({ length: 5 }, (_, i) => ({ id: `f${lastUser}-${i}`, name: 'web_fetch', arguments: { url: 'https://example.com/docs' } })),
      ] }
    }
    const results = messages.slice(lastUser + 1).filter(m => m.role === 'tool')
    assert.equal(results.length, 9)
    results.forEach(m => assert.doesNotThrow(() => JSON.parse(m.content)))
    return { content: lastUser === 1 ? '第一轮回答' : '第二轮回答' }
  } }
  const out = capture()
  await chat({ llm, webOptions: {
    apiKey: 'fixture',
    searchFetch: async () => { searches++; return Response.json({ results: [] }) },
    readPage: async (url) => {
      if (!url.endsWith('/robots.txt')) pages++
      return { url, status: url.endsWith('/robots.txt') ? 404 : 200, contentType: 'text/plain', text: '正文' }
    },
  } }, Readable.from(['第一问\n第二问\n/exit\n不能执行\n']), out.output)
  assert.equal(searches, 8)
  assert.equal(pages, 10)
  assert.match(out.text(), /第一轮回答[\s\S]*第二轮回答/)
  assert.doesNotMatch(out.text(), /错误/)
})

test('空行、超长输入和 /exit 不调用模型，回答清除终端控制字符', async () => {
  let calls = 0
  const out = capture()
  await chat({ llm: { async complete() { calls++; return { content: '\x1b[31m回答\x1b[0m\x07' } } }, webOptions: { apiKey: 'fixture' } },
    Readable.from(['\n' + '长'.repeat(2001) + '\n问题\n/exit\n不执行\n']), out.output)
  assert.equal(calls, 1)
  assert.match(out.text(), /2000 字符/)
  assert.match(out.text(), /助手：回答/)
  assert.doesNotMatch(out.text(), /\x1b|\x07/)
})

test('聊天帮助和无效命令在本地处理，路径开头的问题仍可提问', async () => {
  const out = capture()
  const queries: string[] = []
  const question = '/Users/example/project 是什么目录？'
  await chat({
    llm: { async complete({ messages }) {
      queries.push(messages.at(-1)?.content ?? '')
      return { content: '已回答' }
    } },
    webOptions: { apiKey: 'fixture' },
  }, Readable.from([`/help\n/hepl\n/trcae 1\n/exit now\n${question}\n/exit\n不会执行\n`]), out.output)
  assert.deepEqual(queries, [question])
  assert.match(out.text(), /你：\/help 查看帮助/)
  assert.equal(out.text().match(/无效聊天命令/g)?.length, 3)
  assert.match(out.text(), /助手：已回答/)
})

test('聊天单轮超时或模型失败后仍可继续，EOF 正常结束', async () => {
  let calls = 0
  const out = capture()
  const llm: Llm = { async complete({ messages, signal }) {
    if (++calls === 1) return { content: '已有回答' }
    if (calls === 2) return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    if (calls === 3) throw new Error('模拟请求失败')
    assert.deepEqual(messages.slice(1), [
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '已有回答' },
      { role: 'user', content: '继续' },
    ])
    return { content: '恢复成功' }
  } }
  await chat({ llm, webOptions: { apiKey: 'fixture' } }, Readable.from(['第一问\n超时\n失败\n继续\n']), out.output, 10)
  assert.equal(calls, 4)
  assert.match(out.text(), /本轮超过[\s\S]*模拟请求失败[\s\S]*恢复成功/)
})

test('批量工具取消后保留完整工具日志，下一轮模型上下文排除取消轮', async () => {
  const controller = new AbortController()
  const session = new Session()
  let calls = 0
  let executions = 0
  const llm: Llm = { async complete({ messages }) {
    if (++calls === 1) return { toolCalls: ['a', 'b'].map(id => ({ id, name: 'cancel', arguments: {} })) }
    assert.deepEqual(messages, [{ role: 'user', content: '继续' }])
    return { content: '继续成功' }
  } }
  const agent = new Agent({ llm, session, tools: [{
    name: 'cancel', description: '', parameters: { type: 'object', properties: {} },
    async execute() { executions++; controller.abort(new Error('取消测试')); throw controller.signal.reason },
  }] })
  await assert.rejects(agent.run('取消', controller.signal), /取消测试/)
  assert.equal(executions, 1)
  assert.equal(await agent.run('继续'), '继续成功')
  assert.deepEqual(session.history().filter(message => message.role === 'tool').map(message => message.toolCallId), ['a', 'b'])
  assert(session.snapshot().some(e => e.payload.type === 'turn/error'))
  agent.dispose()
})

test('trace 按调用 ID 配对事件，支持详情、未完成调用和无效编号', () => {
  const time = '2026-11-19T00:00:00.000Z'
  const events: SessionEvent[] = [
    { seq: 1, time, payload: { type: 'tool/start', turnId: 'turn', step: 1, call: { id: 'a', name: 'web_search', arguments: { query: 'Node.js' } } } },
    { seq: 2, time, payload: { type: 'tool/start', turnId: 'turn', step: 1, call: { id: 'b', name: 'web_fetch', arguments: { url: 'https://example.com' } } } },
    { seq: 3, time, payload: { type: 'tool/end', turnId: 'turn', step: 1, call: { id: 'a', name: 'web_search', arguments: { query: 'Node.js' } }, output: '搜索结果' } },
    { seq: 4, time, payload: { type: 'tool/error', turnId: 'turn', step: 1, call: { id: 'b', name: 'web_fetch', arguments: { url: 'https://example.com' } }, error: '读取失败' } },
    { seq: 5, time, payload: { type: 'tool/start', turnId: 'second-turn', step: 1, call: { id: 'a', name: 'web_fetch', arguments: { url: 'https://example.com/pending' } } } },
  ]
  assert.equal(formatToolTrace(events), '工具调用：\n1. web_search [已完成]\n2. web_fetch [失败]\n3. web_fetch [进行中]')
  assert.match(formatToolTrace(events, '1'), /ID：a[\s\S]*"query": "Node.js"[\s\S]*返回结果：\n搜索结果/)
  assert.match(formatToolTrace(events, '2'), /状态：失败[\s\S]*错误：\n读取失败/)
  assert.match(formatToolTrace(events, '3'), /状态：进行中[\s\S]*返回结果：尚未返回/)
  assert.match(formatToolTrace(events, '4'), /无效编号 4.*3 次工具调用/)
  assert.match(formatToolTrace(events, 'abc'), /编号必须是正整数/)
  assert.equal(formatToolTrace([]), '本次会话暂无工具调用。')
})

test('trace 详情截断过长结果', () => {
  const call = { id: 'long', name: 'web_fetch', arguments: {} }
  const events: SessionEvent[] = [
    { seq: 1, time: '2026-11-19T00:00:00.000Z', payload: { type: 'tool/start', turnId: 'turn', step: 1, call } },
    { seq: 2, time: '2026-11-19T00:00:00.000Z', payload: { type: 'tool/end', turnId: 'turn', step: 1, call, output: `${'长'.repeat(4000)}不应显示` } },
  ]
  const detail = formatToolTrace(events, '1')
  assert.match(detail, /内容过长，已截断/)
  assert.doesNotMatch(detail, /不应显示/)
})

test('空 trace 和无效编号不调用模型或搜索', async () => {
  let calls = 0
  let searches = 0
  const out = capture()
  await chat({
    llm: { async complete() { calls++; return { content: '不应执行' } } },
    webOptions: { apiKey: 'fixture', searchFetch: async () => { searches++; return Response.json({ results: [] }) } },
  }, Readable.from(['/trace\n/trace 1\n/trace abc\n/trace 0\n/exit\n不应执行\n']), out.output)
  assert.equal(calls, 0)
  assert.equal(searches, 0)
  assert.match(out.text(), /暂无工具调用[\s\S]*无效编号 1[\s\S]*编号必须是正整数/)
  assert.doesNotMatch(out.text(), /助手：/)
})

test('trace 列表和详情在本地读取会话，显示过滤后的工具输出', async () => {
  let calls = 0
  let searches = 0
  const out = capture()
  const llm: Llm = { async complete() {
    calls++
    if (calls === 1) return { toolCalls: [{ id: 'fixed-call', name: 'web_search', arguments: { query: 'Node.js' } }] }
    return { content: '回答完成' }
  } }
  await chat({
    llm,
    webOptions: { apiKey: 'fixture', searchFetch: async () => {
      searches++
      return Response.json({ results: [{ title: '结果', url: 'https://example.com', content: '\x1b[31m摘要\x1b[0m\x07' }] })
    } },
  }, Readable.from(['问题\n/trace\n/trace 1\n/trace 2\n/trace nope\n/exit\n不应执行\n']), out.output)
  assert.equal(calls, 2)
  assert.equal(searches, 1)
  assert.match(out.text(), /1\. web_search \[已完成\][\s\S]*ID：fixed-call[\s\S]*"query": "Node.js"[\s\S]*摘要/)
  assert.match(out.text(), /无效编号 2.*1 次工具调用[\s\S]*编号必须是正整数/)
  assert.doesNotMatch(out.text(), /\x1b|\x07/)
})

test('保存并关闭聊天后可按会话 ID 恢复上下文和 trace，旧工具不会重跑', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-chat-resume-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const created = createSessionRecord(directory)
  let firstCalls = 0
  let searches = 0
  const firstLlm: Llm = { async complete() {
    firstCalls++
    if (firstCalls === 1) return { toolCalls: [{ id: 'old-call', name: 'web_search', arguments: { query: '旧问题' } }] }
    return { content: '第一轮回答' }
  } }
  const webOptions = { apiKey: 'fixture', searchFetch: async () => {
    searches++
    return Response.json({ results: [{ title: '旧结果', url: 'https://example.com', content: '旧搜索摘要' }] })
  } }
  await chat({ llm: firstLlm, webOptions }, Readable.from(['第一问\n/exit\n']), capture().output, 120_000, created.path, created)
  const saved = readFileSync(created.path, 'utf8')
  assert.match(saved, /"type":"message"/)
  assert.match(saved, /"type":"turn\/end"/)
  assert.doesNotMatch(saved, /fixture|DEEPSEEK_API_KEY|TAVILY_API_KEY/)

  const restored = loadSessionRecord(directory, created.id)
  let secondCalls = 0
  let received: Message[] = []
  const secondLlm: Llm = { async complete({ messages }) {
    secondCalls++
    received = structuredClone(messages)
    return { content: '第二轮回答' }
  } }
  const out = capture()
  await chat({ llm: secondLlm, webOptions }, Readable.from(['/trace\n/trace 1\n第二问\n/exit\n']), out.output, 120_000, restored.path, restored)
  assert.equal(firstCalls, 2)
  assert.equal(secondCalls, 1)
  assert.equal(searches, 1)
  assert.deepEqual(received.filter(message => message.role === 'user').map(message => message.content), ['第一问', '第二问'])
  assert(received.some(message => message.role === 'assistant' && message.content === '第一轮回答'))
  assert(received.some(message => message.role === 'tool' && message.toolCallId === 'old-call' && message.content.includes('旧搜索摘要')))
  assert.match(out.text(), /1\. web_search \[已完成\][\s\S]*ID：old-call[\s\S]*旧搜索摘要/)
  const lines = readFileSync(restored.path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map((item: SessionEvent) => item.seq), Array.from({ length: lines.length }, (_, index) => index + 1))
})

const cli = fileURLToPath(new URL('../src/chat.ts', import.meta.url))
const env = { ...process.env, DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_MODEL: 'fixture', TAVILY_API_KEY: 'fixture', DEEPSEEK_BASE_URL: 'https://example.invalid/v1' }

test('聊天帮助和缺少配置无需联网', () => {
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.match(help, /每轮最多搜索 4 次/)
  assert.match(help, /\/help 查看帮助/)
  assert.match(help, /\/trace 编号/)
  assert.match(help, /--resume <会话ID>/)
  assert.throws(() => execFileSync(process.execPath, [cli], { env: { ...env, DEEPSEEK_API_KEY: '' }, stdio: 'pipe' }),
    (error: any) => /缺少 DEEPSEEK_API_KEY/.test(error.stderr.toString()))
})

test('新会话启动显示 ID，空记录也能恢复，不调用模型', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-chat-home-'))
  try {
    const stdout = execFileSync(process.execPath, [cli], {
      env: { ...env, HOME: home }, input: '/exit\n', encoding: 'utf8',
    })
    const id = stdout.match(/会话 ID：([A-Za-z0-9-]+)/)?.[1]
    assert(id)
    assert(existsSync(join(home, '.dsh-web-agent', 'sessions', id, 'session.jsonl')))
    const restored = execFileSync(process.execPath, [cli, '--resume', id], {
      env: { ...env, HOME: home }, input: '/exit\n', encoding: 'utf8',
    })
    assert.match(restored, /已恢复会话/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('两个 CLI 进程不能同时写入同一会话，退出后可以恢复', { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-chat-home-'))
  const directory = join(home, '.dsh-web-agent', 'sessions')
  const config = { llm: { async complete() { return { content: '已保存' } } }, webOptions: { apiKey: 'fixture' } }
  const record = createSessionRecord(directory)
  await chat(config, Readable.from(['第一问\n']), capture().output, 120_000, record.path, record)
  const saved = readFileSync(record.path, 'utf8')
  const options = { env: { ...env, HOME: home } }
  const args = [cli, '--resume', record.id]
  const owner = spawn(process.execPath, args, options)
  t.after(async () => {
    if (owner.exitCode === null && owner.signalCode === null) {
      const exited = once(owner, 'exit')
      owner.kill('SIGKILL')
      await exited
    }
    rmSync(home, { recursive: true, force: true })
  })
  const [firstOutput] = await once(owner.stdout, 'data')
  assert.match(firstOutput.toString(), /dsh-web-agent/)
  assert.throws(() => execFileSync(process.execPath, args, { ...options, input: '/exit\n', stdio: 'pipe' }), /已被锁定/)
  assert.equal(readFileSync(record.path, 'utf8'), saved)
  const separate = execFileSync(process.execPath, [cli], { ...options, input: '/exit\n', encoding: 'utf8' })
  assert.match(separate, /会话 ID/)

  const exited = once(owner, 'exit')
  owner.stdin.end('/exit\n')
  assert.deepEqual(await exited, [0, null])
  assert.match(execFileSync(process.execPath, args, { ...options, input: '/exit\n', encoding: 'utf8' }), /已恢复会话/)
})

test('真实聊天进程：生成中 SIGINT 取消后能追问，空闲 SIGINT 退出', { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-chat-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const preload = `let calls = 0;
    globalThis.fetch = async (_url, init) => {
      if (++calls === 1) {
        process.stderr.write('READY' + String.fromCharCode(10));
        return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
      }
      const messages = JSON.parse(init.body).messages;
      if (messages.some(m => m.content === '第一问')) throw new Error('取消轮进入模型上下文');
      return Response.json({ choices: [{ message: { content: '追问成功' } }] });
    }`
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), cli], {
    env: { ...env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => child.kill())
  let stdout = ''
  let stderr = ''
  let cancelled = false
  let followup = false
  let exiting = false
  child.stderr.on('data', (data) => {
    stderr += data.toString()
    if (!cancelled && stderr.includes('READY')) { cancelled = true; child.kill('SIGINT') }
  })
  child.stdout.on('data', (data) => {
    stdout += data.toString()
    if (!followup && stdout.includes('本轮已取消')) { followup = true; child.stdin.write('继续\n') }
    if (!exiting && stdout.includes('追问成功') && stdout.endsWith('你：')) { exiting = true; child.kill('SIGINT') }
  })
  child.stdin.write('第一问\n')
  const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
  assert.equal(code, 0, stderr)
  assert.equal(exiting, true)
  assert.match(stdout, /本轮已取消[\s\S]*追问成功/)
})
