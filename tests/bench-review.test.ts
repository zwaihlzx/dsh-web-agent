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
