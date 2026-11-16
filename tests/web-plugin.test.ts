import assert from 'node:assert/strict'
import test from 'node:test'
import { applyPlugins, createScope } from '../src/core/index.ts'
import { webPlugin } from '../src/web/plugin.ts'
import { WEB_PROMPT } from '../src/web/prompt.ts'

test('web 插件注册搜索、抓取两个工具和一段网页提示', () => {
  const scope = createScope({})
  const uninstall = applyPlugins([webPlugin({ apiKey: 'test-key' })], scope)

  assert.deepEqual(scope.tools().map(tool => tool.name), ['web_search', 'web_fetch'])
  assert.deepEqual(scope.sections().map(section => section.name), ['web'])
  assert.equal(scope.sections()[0]?.text, WEB_PROMPT)

  uninstall()

  assert.deepEqual(scope.tools(), [])
  assert.deepEqual(scope.sections(), [])
})
