import assert from 'node:assert/strict'
import test from 'node:test'
import { Agent, createScope } from '../src/core/index.ts'
import type { AgentPlugin, AgentTool, Llm, Message } from '../src/core/index.ts'

function echoTool(text: string): AgentTool {
  return {
    name: 'echo',
    description: '返回固定文本',
    parameters: { type: 'object', properties: {} },
    async execute() { return text },
  }
}

test('Agent 从作用域解析工具并把调用写回会话', async () => {
  const scope = createScope({})
  scope.registerTool(echoTool('来自作用域工具'))
  let step = 0
  const llm: Llm = {
    async complete() {
      step++
      return step === 1
        ? { toolCalls: [{ id: 'echo-1', name: 'echo', arguments: {} }] }
        : { content: '完成' }
    },
  }

  const agent = new Agent({ llm, scope })
  const output = await agent.run('调用 echo')

  assert.equal(output, '完成')
  const toolMessage = agent.session.history().find(message => message.role === 'tool')
  assert.equal(toolMessage?.content, '来自作用域工具')
})

test('作用域提示段遮蔽全局基础段并进入系统消息', async () => {
  const scope = createScope({})
  scope.registerSection({ name: 'base', order: 0, text: '作用域基础提示' })
  let seen: Message[] = []
  const llm: Llm = {
    async complete(input) {
      seen = input.messages
      return { content: '好的' }
    },
  }

  const agent = new Agent({ llm, scope, systemPrompt: '全局基础提示' })
  await agent.run('你好')

  assert.equal(seen[0]?.role, 'system')
  assert.equal(seen[0]?.content, '作用域基础提示')
})

test('插件注入的工具随 Agent.dispose 一并撤销', () => {
  const plugin: AgentPlugin = {
    name: 'echo-plugin',
    apply(ctx) { ctx.registerTool(echoTool('插件工具')) },
  }
  const llm: Llm = { async complete() { return { content: '完成' } } }

  const agent = new Agent({ llm, plugins: [plugin] })
  assert.deepEqual(agent.scope.tools().map(tool => tool.name), ['echo'])

  agent.dispose()

  assert.deepEqual(agent.scope.tools(), [])
  assert.throws(() => agent.scope.registerTool(echoTool('迟到')), /作用域已释放/)
})

test('外部注入的作用域在 Agent.dispose 后仍可用', () => {
  const scope = createScope({})
  const llm: Llm = { async complete() { return { content: '完成' } } }

  const agent = new Agent({ llm, scope })
  agent.dispose()

  scope.registerTool(echoTool('外部工具'))
  assert.deepEqual(scope.tools().map(tool => tool.name), ['echo'])
})

test('插件清理失败也释放 Agent 自有作用域，外部作用域仍可注册', () => {
  for (const external of [undefined, createScope({})]) {
    const agent = new Agent({
      llm: { async complete() { return { content: '完成' } } },
      scope: external,
      plugins: [{ name: 'failed-cleanup', apply(ctx) {
        ctx.registerTool(echoTool('插件工具'))
        return () => { throw new Error('清理失败') }
      } }],
    })
    assert.throws(() => agent.dispose(), AggregateError)
    assert.deepEqual(agent.scope.tools(), [])
    assert.doesNotThrow(() => agent.dispose())
    if (external) assert.doesNotThrow(() => external.registerTool(echoTool('仍可使用')))
    else assert.throws(() => agent.scope.registerTool(echoTool('已释放')), /作用域已释放/)
    external?.dispose()
  }
})
