import assert from 'node:assert/strict'
import test from 'node:test'
import { createBenchReview } from '../src/bench-review.ts'
import { Agent } from '../src/core/index.ts'
import type { Llm, Message, ModelReply, ToolCall } from '../src/core/types.ts'
import { createWebTools, webLimits } from '../src/web/tools.ts'

const question = '请核实实际搭载的精确旅客人数。'
const tools = createWebTools({ apiKey: 'fixture' })
const signal = new AbortController().signal
const messages: Message[] = [{ role: 'user', content: question }]
const initial = { messages, tools, signal }
const draft = { content: '近 130 名，精确数值待核实。' }
const fetchCall: ToolCall = { id: 'provider-call', name: 'web_fetch', arguments: { url: 'https://example.com/original' } }

function setup(replies: ModelReply[], attempts = { search: 1, read: 1 }, timeLeftMs = 120_000) {
  const requests: Parameters<Llm['complete']>[0][] = []
  const model = createBenchReview({
    async complete(input) {
      requests.push(input)
      const reply = replies[requests.length - 1]
      assert.ok(reply, '出现了未安排的模型调用')
      return reply
    },
  }, question, attempts, performance.now() + timeLeftMs)
  return { model, requests }
}

test('精确数字缺证据时只补一次正文读取，再用新证据作答', async () => {
  const finalAnswer = { content: '实际搭载 128 名旅客。' }
  const { model, requests } = setup([draft, { toolCalls: [fetchCall] }, finalAnswer], { search: webLimits.search, read: 1 })
  const reads: unknown[] = []
  const agent = new Agent({
    llm: model,
    tools: tools.map(tool => ({
      ...tool,
      async execute(args) {
        reads.push({ name: tool.name, args })
        return JSON.stringify({ text: '实际搭载 128 名旅客。' })
      },
    })),
  })
  const answer = await agent.run(question, signal)
  assert.deepEqual(reads, [{ name: 'web_fetch', args: fetchCall.arguments }])
  assert.deepEqual(requests[1].tools.map(tool => tool.name), ['web_fetch'])
  assert.match(requests[1].messages.at(-1)?.content ?? '', /复核原始问题与初稿/)
  assert.ok(requests[2].messages.some(message => message.role === 'tool' && message.content.includes('128')))
  assert.deepEqual(requests[2].tools, [])
  assert.equal(answer, finalAnswer.content)
  assert.deepEqual(model.stats, { modelCalls: 3, review: 'revised' })
})

test('复核无缺口、不允许的批量补查以及预算不足时都保留初稿', async () => {
  for (const response of [{ content: 'KEEP' }, { toolCalls: [fetchCall, fetchCall] }]) {
    const { model } = setup([draft, response])
    assert.deepEqual(await model.complete(initial), draft)
    assert.deepEqual(model.stats, { modelCalls: 2, review: 'no_followup' })
  }
  for (const [attempts, timeLeft] of [[{ ...webLimits }, 120_000], [{ search: 1, read: 1 }, 25_000]] as const) {
    const { model } = setup([draft], attempts, timeLeft)
    assert.deepEqual(await model.complete(initial), draft)
    assert.deepEqual(model.stats, { modelCalls: 1, review: 'no_reserve' })
  }
})

test('不重复已有来源，补查失败也不改写有依据的初稿', async () => {
  const repeated = setup([draft, { toolCalls: [fetchCall] }]).model
  const previous: Message[] = [...messages,
    { role: 'assistant', content: '', toolCalls: [fetchCall] },
    { role: 'tool', content: 'Error: 读取超时', toolCallId: fetchCall.id },
  ]
  assert.deepEqual(await repeated.complete({ ...initial, messages: previous }), draft)
  const { model } = setup([draft, { toolCalls: [fetchCall] }])
  const followup = (await model.complete(initial)).toolCalls?.[0]
  assert.ok(followup)
  assert.deepEqual(await model.complete({
    ...initial, messages: [...messages, { role: 'tool', content: 'Error: 读取超时', toolCallId: followup.id }],
  }), draft)
  assert.deepEqual(model.stats, { modelCalls: 2, review: 'draft_preserved' })
})

test('初稿已截断时不额外补查，留给诊断识别', async () => {
  const truncated = { ...draft, finishReason: 'length' }
  const { model } = setup([truncated])
  assert.deepEqual(await model.complete(initial), truncated)
  assert.deepEqual(model.stats, { modelCalls: 1, review: 'draft_truncated' })
})

for (const hasRelevantCandidate of [true, false]) {
  const scenario = hasRelevantCandidate ? '两次搜索后先试读，首次读取失败后仍能补搜作答' : '前两次候选偏题时仍能定向补搜作答'
  test(scenario, async () => {
    const attempts = { search: 0, read: 0 }
    const actions: string[] = []
    const originalPrompt = '以可读正文核实事实。'
    const firstSource = 'https://news.example.com/trip'
    const verifiedSource = 'https://docs.example.org/record'
    const webTools = createWebTools({
      apiKey: 'fixture',
      onAttempt: (kind) => { attempts[kind]++ },
      searchFetch: async (_url, init) => {
        const { query } = JSON.parse(String(init?.body)) as { query: string }
        actions.push(`search:${query}`)
        if (query === '补查实际旅客人数') {
          return Response.json({ results: [{ url: verifiedSource, title: '实载记录', content: '公布了实际人数' }] })
        }
        return Response.json({ results: [hasRelevantCandidate
          ? { url: firstSource, title: '行程报道', content: '提及本次行程的实际人数' }
          : { url: 'https://info.example.net/schedule', title: '行程时刻表', content: '只有发车时间' }] })
      },
      readPage: async (url) => {
        if (url === 'https://news.example.com/robots.txt') {
          actions.push('read:首选')
          return { url, status: 503, contentType: 'text/plain', text: '' }
        }
        if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: 'text/plain', text: '' }
        actions.push('read:备选')
        return { url, status: 200, contentType: 'text/plain', text: '实际搭载 128 名旅客。' }
      },
    })
    const question = '根据公开资料核实行程的旅客人数。'
    const searchFor = (id: string, query: string): ModelReply => ({
      toolCalls: [{ id, name: 'web_search', arguments: { query } }],
    })
    const read = (id: string, url: string): ModelReply => ({
      toolCalls: [{ id, name: 'web_fetch', arguments: { url } }],
    })
    const llm = createBenchReview({
      async complete(input) {
        const system = input.messages.find(message => message.role === 'system')?.content ?? ''
        assert.ok(system.includes(originalPrompt))
        const needsChoice = attempts.search === 2 && attempts.read === 0
        assert.equal(system.includes('已有两次实际搜索'), needsChoice)
        if (attempts.search < 2) return searchFor(`search-${attempts.search}`, `初查 ${attempts.search + 1}`)

        const latest = input.messages.findLast(message => message.role === 'tool')?.content ?? ''
        if (latest.startsWith('Error:')) return searchFor('recovery', '补查实际旅客人数')
        const result = JSON.parse(latest) as { text?: string; results?: { url: string; title: string }[] }
        if (result.text) return { content: result.text }
        if (needsChoice) {
          assert.match(system, /从已有摘要中.*选择.*正文/)
          assert.match(system, /缺失事实.*定向搜索/)
          const candidate = result.results?.find(item => item.title === '行程报道')
          return candidate ? read('first-read', candidate.url) : searchFor('recovery', '补查实际旅客人数')
        }
        assert.ok(result.results?.[0])
        return read('final-read', result.results[0].url)
      },
    }, question, attempts, performance.now() + 120_000)
    const agent = new Agent({ llm, tools: webTools, systemPrompt: originalPrompt })
    assert.equal(await agent.run(question, signal), '实际搭载 128 名旅客。')
    assert.deepEqual(actions, [
      'search:初查 1', 'search:初查 2',
      ...(hasRelevantCandidate ? ['read:首选'] : []),
      'search:补查实际旅客人数', 'read:备选',
    ])
    assert.deepEqual(attempts, { search: 3, read: hasRelevantCandidate ? 2 : 1 })
    assert.equal(llm.stats.modelCalls, hasRelevantCandidate ? 6 : 5)
  })
}
