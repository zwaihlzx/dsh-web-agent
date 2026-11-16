import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chat } from '../src/chat.ts'
import { Agent, Session } from '../src/core/index.ts'
import type { Llm } from '../src/core/index.ts'

function capture() {
  let text = ''
  return {
    output: new Writable({ write(chunk, _encoding, done) { text += chunk.toString(); done() } }),
    text: () => text,
  }
}

test('聊天复用历史，每轮搜索两次、读取三页的预算独立', async () => {
  let searches = 0
  let pages = 0
  const llm: Llm = { async complete({ messages }) {
    const lastUser = messages.findLastIndex(m => m.role === 'user')
    if (messages.at(-1)?.role === 'user') {
      if (lastUser > 1) assert(messages.some(m => m.content === '第一轮回答'))
      return { toolCalls: [
        ...Array.from({ length: 2 }, (_, i) => ({ id: `s${lastUser}-${i}`, name: 'web_search', arguments: { query: 'Agent' } })),
        ...Array.from({ length: 3 }, (_, i) => ({ id: `f${lastUser}-${i}`, name: 'web_fetch', arguments: { url: 'https://example.com/docs' } })),
      ] }
    }
    const results = messages.slice(lastUser + 1).filter(m => m.role === 'tool')
    assert.equal(results.length, 5)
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
  assert.equal(searches, 4)
  assert.equal(pages, 6)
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

test('聊天单轮超时或模型失败后仍可继续，EOF 正常结束', async () => {
  let calls = 0
  const out = capture()
  const llm: Llm = { async complete({ signal }) {
    if (++calls === 1) return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    if (calls === 2) throw new Error('模拟请求失败')
    return { content: '恢复成功' }
  } }
  await chat({ llm, webOptions: { apiKey: 'fixture' } }, Readable.from(['超时\n失败\n继续\n']), out.output, 10)
  assert.equal(calls, 3)
  assert.match(out.text(), /本轮超过[\s\S]*模拟请求失败[\s\S]*恢复成功/)
})

test('批量工具执行中取消补齐未执行的调用，下一轮历史仍合法', async () => {
  const controller = new AbortController()
  const session = new Session()
  let calls = 0
  let executions = 0
  const llm: Llm = { async complete({ messages }) {
    if (++calls === 1) return { toolCalls: ['a', 'b'].map(id => ({ id, name: 'cancel', arguments: {} })) }
    const assistant = messages.findIndex(m => !!m.toolCalls)
    assert.deepEqual(messages.slice(assistant + 1, assistant + 3).map(m => m.toolCallId), ['a', 'b'])
    assert.equal(messages.at(-1)?.content, '继续')
    return { content: '继续成功' }
  } }
  const agent = new Agent({ llm, session, tools: [{
    name: 'cancel', description: '', parameters: { type: 'object', properties: {} },
    async execute() { executions++; controller.abort(new Error('取消测试')); throw controller.signal.reason },
  }] })
  await assert.rejects(agent.run('取消', controller.signal), /取消测试/)
  assert.equal(executions, 1)
  assert.equal(await agent.run('继续'), '继续成功')
  assert(session.snapshot().some(e => e.payload.type === 'turn/error'))
  agent.dispose()
})

const cli = fileURLToPath(new URL('../src/chat.ts', import.meta.url))
const env = { ...process.env, DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_MODEL: 'fixture', TAVILY_API_KEY: 'fixture', DEEPSEEK_BASE_URL: 'https://example.invalid/v1' }

test('聊天帮助和缺少配置无需联网', () => {
  assert.match(execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' }), /每轮最多搜索 2 次/)
  assert.throws(() => execFileSync(process.execPath, [cli], { env: { ...env, DEEPSEEK_API_KEY: '' }, stdio: 'pipe' }),
    (error: any) => /缺少 DEEPSEEK_API_KEY/.test(error.stderr.toString()))
})

test('真实聊天进程：生成中 SIGINT 取消后能追问，空闲 SIGINT 退出', { timeout: 5000 }, async (t) => {
  const preload = `let calls = 0;
    globalThis.fetch = async (_url, init) => {
      if (++calls === 1) {
        process.stderr.write('READY' + String.fromCharCode(10));
        return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
      }
      const messages = JSON.parse(init.body).messages;
      if (!messages.some(m => m.content === '第一问')) throw new Error('缺少历史');
      return Response.json({ choices: [{ message: { content: '追问成功' } }] });
    }`
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), cli], { env, stdio: ['pipe', 'pipe', 'pipe'] })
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
