import assert from 'node:assert/strict'
import test from 'node:test'
import { applyPlugins, createScope } from '../src/core/index.ts'
import { webPlugin } from '../src/web/plugin.ts'
import { WEB_PROMPT } from '../src/web/prompt.ts'

test('web 插件注册搜索、抓取两个工具，以及日期与网页两段提示', () => {
  const scope = createScope({})
  const uninstall = applyPlugins([webPlugin({ apiKey: 'test-key' })], scope)

  assert.deepEqual(scope.tools().map(tool => tool.name), ['web_search', 'web_fetch'])
  assert.deepEqual(scope.sections().map(section => section.name), ['now', 'web'])
  assert.match(scope.sections()[0]?.text ?? '', /当前日期（北京时间）/)
  assert.equal(scope.sections()[1]?.text, WEB_PROMPT)

  uninstall()

  assert.deepEqual(scope.tools(), [])
  assert.deepEqual(scope.sections(), [])
})

test('网页问答提示要求按需补查并简短作答', () => {
  assert.match(WEB_PROMPT, /先识别问题实际需要回答的事实点/)
  assert.match(WEB_PROMPT, /首轮搜索尽量保留用户原话中的核心实体和问法/)
  assert.match(WEB_PROMPT, /一次只发一个 web_search/)
  assert.match(WEB_PROMPT, /动手检索前，先把原题要求回答的每一项事实拆出来/)
  assert.match(WEB_PROMPT, /把直接问的事实和它依赖的前提一起列出来/)
  assert.match(WEB_PROMPT, /若后一个问题取决于前一个问题的答案，优先查前一个/)
  assert.match(WEB_PROMPT, /对照清单，先判断证据回答的是原题、某个子问题，还是一个相近说法/)
  assert.match(WEB_PROMPT, /优先补会改变最终结论的缺口/)
  assert.match(WEB_PROMPT, /整句说法出处未知时，下一次就查它的早期传播或原始发布/)
  assert.match(WEB_PROMPT, /用完额度后禁止再次调用 web_search/)
  assert.match(WEB_PROMPT, /首轮结果已直接指向答案，读取一份最相关正文核实即可收尾/)
  assert.match(WEB_PROMPT, /问“是什么饮料\/品牌”，首句应答具体品牌或产品/)
  assert.match(WEB_PROMPT, /用户问具体商品或品牌时，答案必须给出具体名称/)
  assert.match(WEB_PROMPT, /再用商品\/品牌关键词补查/)
  assert.match(WEB_PROMPT, /每轮最多搜索 4 次、尝试读取 5 次/)
  assert.match(WEB_PROMPT, /来源冲突时，追查原始出处或找独立来源/)
  assert.match(WEB_PROMPT, /用 web_search 的 timeRange 限定结果/)
  assert.match(WEB_PROMPT, /先选最符合用户所问类别、且有来源直接支持的一种/)
  assert.match(WEB_PROMPT, /每项关键事实紧跟一个已读来源和一段逐字引文/)
  assert.match(WEB_PROMPT, /把目标页面的直达链接作为首行答案/)
  assert.match(WEB_PROMPT, /匹配的标题和发布者指向目标地址.*仅据搜索摘要.*无需读取正文/)
  assert.match(WEB_PROMPT, /未找到可确认的直达链接.*把搜索页作为备选/)
  assert.match(WEB_PROMPT, /首句直接给结论；有外部依据时紧跟来源/)
  assert.match(WEB_PROMPT, /只回答所问的项目和时间点/)
  assert.match(WEB_PROMPT, /不扩展未问的背景或时间线/)
  assert.match(WEB_PROMPT, /简单问题通常用 2–4 句话/)
  assert.match(WEB_PROMPT, /每个关键子问题分别给结论和来源/)
  assert.match(WEB_PROMPT, /前提无法确认时，明确指出哪一项缺证据/)
  assert.match(WEB_PROMPT, /仅据搜索摘要/)
})

test('数值回答先给正文支持的精度，并按来源给出的误差幅度计算区间', () => {
  assert.match(WEB_PROMPT, /正文只支持约数或范围，首句先给正文支持的约数或范围/)
  assert.match(WEB_PROMPT, /仅有搜索摘要时，首句明确说明正文未核实/)
  assert.match(WEB_PROMPT, /中心值直接加减所报告的误差幅度一次/)
})
