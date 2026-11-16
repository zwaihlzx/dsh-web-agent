import assert from 'node:assert/strict'
import test from 'node:test'
import { applyPlugins, assembleSystemPrompt, createScope } from '../src/core/index.ts'
import type { AgentPlugin, AgentTool, PromptSection } from '../src/core/index.ts'

function tool(name: string, description = name): AgentTool {
  return {
    name,
    description,
    parameters: { type: 'object', properties: {} },
    async execute() { return name },
  }
}

function section(name: string, order: number, text: string): PromptSection {
  return { name, order, text }
}

test('作用域隔离注册，子作用域继承并遮蔽同名工具', () => {
  const root = createScope({})
  const child = createScope({}, root)
  const sibling = createScope({}, root)
  root.registerTool(tool('search', '全局搜索'))
  child.registerTool(tool('search', '子级搜索'))
  child.registerTool(tool('fetch', '子级抓取'))

  assert.deepEqual(root.tools().map(item => item.name), ['search'])
  assert.deepEqual(sibling.tools().map(item => item.name), ['search'])
  assert.deepEqual(child.tools().map(item => item.name), ['search', 'fetch'])
  assert.equal(child.tools().find(item => item.name === 'search')?.description, '子级搜索')
})

test('释放作用域只撤销自己的注册，继承层保留', () => {
  const root = createScope({})
  const child = createScope({}, root)
  root.registerTool(tool('search'))
  child.registerTool(tool('fetch'))

  child.dispose()

  assert.deepEqual(child.tools().map(item => item.name), ['search'])
  assert.deepEqual(root.tools().map(item => item.name), ['search'])
  assert.throws(() => child.registerTool(tool('late')), /作用域已释放/)
})

test('系统提示按 order 与名称排序，作用域遮蔽全局分段', () => {
  const scope = createScope({})
  scope.registerSection(section('base', 0, '基础提示'))
  scope.registerSection(section('policy', 10, '作用域安全策略'))
  const global = [section('base', 0, '全局基础'), section('tail', 20, '结尾')]

  assert.equal(
    assembleSystemPrompt(global, scope),
    '基础提示\n\n作用域安全策略\n\n结尾',
  )
})

test('插件通过 apply 注册工具，卸载时全部撤销', () => {
  const scope = createScope({})
  let cleaned = 0
  const plugin: AgentPlugin = {
    name: 'web',
    apply(ctx) {
      ctx.registerTool(tool('search'))
      ctx.registerSection(section('web', 5, '网页工具说明'))
      return () => { cleaned++ }
    },
  }

  const uninstall = applyPlugins([plugin], scope)
  assert.deepEqual(scope.tools().map(item => item.name), ['search'])
  assert.deepEqual(scope.sections().map(item => item.name), ['web'])

  uninstall()
  uninstall()

  assert.deepEqual(scope.tools(), [])
  assert.deepEqual(scope.sections(), [])
  assert.equal(cleaned, 1)
})

test('插件名重复时拒绝加载', () => {
  const scope = createScope({})
  const plugin: AgentPlugin = { name: 'dup', apply() {} }

  assert.throws(() => applyPlugins([plugin, { name: 'dup', apply() {} }], scope), /插件名重复/)
})

test('插件 apply 抛错时回滚已注册内容', () => {
  const scope = createScope({})
  const plugins: AgentPlugin[] = [
    { name: 'ok', apply(ctx) { ctx.registerTool(tool('search')) } },
    { name: 'bad', apply() { throw new Error('插件初始化失败') } },
  ]

  assert.throws(() => applyPlugins(plugins, scope), /插件初始化失败/)
  assert.deepEqual(scope.tools(), [])
})

test('同层重名注册失败后回滚新内容，保留原有工具和提示段', () => {
  const scope = createScope({})
  const originalTool = tool('search')
  const originalSection = section('base', 0, '原提示')
  scope.registerTool(originalTool)
  scope.registerSection(originalSection)

  for (const kind of ['tool', 'section']) {
    assert.throws(() => applyPlugins([{
      name: 'conflict',
      apply(ctx) {
        ctx.registerTool(tool('temporary'))
        if (kind === 'tool') ctx.registerTool(tool('search', '覆盖搜索'))
        else ctx.registerSection(section('base', 0, '覆盖提示'))
      },
    }], scope), /名重复/)
    assert.deepEqual(scope.tools(), [originalTool])
    assert.deepEqual(scope.sections(), [originalSection])
  }

  const child = createScope({}, scope)
  child.registerSection(section('base', 0, '子级提示'))
  assert.equal(child.sections()[0].text, '子级提示')
})

test('重复撤销旧注册不会删除后来重新注册的同一对象', () => {
  const scope = createScope({})
  const entry = tool('search')
  const prompt = section('base', 0, '提示')
  const oldTool = scope.registerTool(entry)
  const oldSection = scope.registerSection(prompt)
  oldTool()
  oldSection()
  const newTool = scope.registerTool(entry)
  const newSection = scope.registerSection(prompt)

  oldTool()
  oldSection()
  assert.deepEqual(scope.tools(), [entry])
  assert.deepEqual(scope.sections(), [prompt])
  newTool()
  newSection()
  assert.deepEqual(scope.tools(), [])
  assert.deepEqual(scope.sections(), [])
})

test('插件清理报错后仍逆序执行全部清理，重复卸载不再执行', () => {
  const scope = createScope({})
  const order: string[] = []
  const failures = [new Error('a 清理失败'), new Error('b 清理失败')]
  const uninstall = applyPlugins(['a', 'b'].map((name, index) => ({
    name,
    apply(ctx) {
      ctx.registerTool(tool(name))
      ctx.registerSection(section(name, 0, name))
      return () => { order.push(name); throw failures[index] }
    },
  } satisfies AgentPlugin)), scope)

  assert.throws(uninstall, (error: unknown) => {
    assert(error instanceof AggregateError)
    assert.deepEqual(error.errors, [failures[1], failures[0]])
    return true
  })
  assert.deepEqual(scope.tools(), [])
  assert.deepEqual(scope.sections(), [])
  assert.doesNotThrow(uninstall)
  assert.deepEqual(order, ['b', 'a'])
})

test('插件初始化和回滚都失败时保留两种错误，注册仍全部撤销', () => {
  const scope = createScope({})
  const loadError = new Error('初始化失败')
  const cleanupError = new Error('清理失败')
  assert.throws(() => applyPlugins([
    { name: 'first', apply(ctx) {
      ctx.registerTool(tool('first'))
      return () => { throw cleanupError }
    } },
    { name: 'second', apply(ctx) {
      ctx.registerTool(tool('second'))
      throw loadError
    } },
  ], scope), (error: unknown) => {
    assert(error instanceof AggregateError)
    assert.deepEqual(error.errors, [loadError, cleanupError])
    return true
  })
  assert.deepEqual(scope.tools(), [])
})
