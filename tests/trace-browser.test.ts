import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'
import type { ReadStream, WriteStream } from 'node:tty'
import { browseToolTrace } from '../src/trace-browser.ts'

function terminal() {
  let screen = ''
  const input = Object.assign(new PassThrough({ autoDestroy: false }), {
    isRaw: false,
    setRawMode(value: boolean) { this.isRaw = value; return this },
  })
  input.pause()
  const output = Object.assign(new Writable({ write(chunk, _encoding, done) { screen += chunk.toString(); done() } }), {
    rows: 6,
    columns: 60,
  })
  return {
    input,
    output,
    screen: () => screen.slice(screen.lastIndexOf('\x1b[2J') + 4),
    capture: () => screen,
    browse(entries: string[], detail: (number: number) => string) {
      return browseToolTrace(input as unknown as ReadStream, output as unknown as WriteStream, entries, detail)
    },
  }
}

test('trace 浏览器选择、展开、翻页，退出后恢复终端状态', { timeout: 1_000 }, async () => {
  const tty = terminal()
  const browsing = tty.browse(['1. 搜索', '2. 读取', '3. 失败'], (number) => {
    assert.equal(number, 2)
    return 'URL：示例\n状态：完成\n正文：\x1b[31m第二页\x1b[0m'
  })
  assert.match(tty.screen(), /> 1\. 搜索/)
  tty.input.write('\x1b[6~')
  assert.match(tty.screen(), /2\/2[\s\S]*> 3\. 失败/)
  tty.input.write('\x1b[A\r')
  assert.match(tty.screen(), /URL：示例/)
  assert.doesNotMatch(tty.screen(), /第二页/)
  tty.input.write('\x1b[6~')
  assert.match(tty.screen(), /2\/2[\s\S]*正文：第二页/)
  assert.doesNotMatch(tty.screen(), /\x1b\[31m/)
  tty.input.emit('keypress', undefined, { name: 'escape' })
  assert.match(tty.screen(), /> 2\. 读取/)
  tty.input.write('q')
  await browsing
  assert.equal(tty.input.isRaw, false)
  assert.equal(tty.input.isPaused(), true)
  assert.match(tty.capture(), /\x1b\[\?1049l$/)
})

test('trace 浏览器在 EOF 时退出；没有工具时不接管终端', { timeout: 1_000 }, async () => {
  const tty = terminal()
  await tty.browse([], () => assert.fail('没有可读详情'))
  assert.equal(tty.capture(), '')
  const browsing = tty.browse(['1. 搜索'], () => '结果')
  tty.input.end()
  await browsing
  assert.equal(tty.input.isRaw, false)
  assert.match(tty.capture(), /\x1b\[\?1049l$/)
})
