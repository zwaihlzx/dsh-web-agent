import assert from 'node:assert/strict'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import test from 'node:test'
import { decodeTextBody, decompressBody } from '../src/web/decode.ts'

const signal = () => new AbortController().signal
const encodingError = (code: string) => (error: unknown) => (error as { code?: string }).code === code

test('gzip、Brotli、deflate、identity 和可靠 gzip 特征均正确解压', async () => {
  const source = Buffer.from('独立合成正文：gzip / Brotli / deflate。', 'utf8')
  for (const [encoding, bytes] of [
    ['gzip', gzipSync(source)],
    ['br', brotliCompressSync(source)],
    ['deflate', deflateSync(source)],
    ['identity', source],
    ['', source],
    ['', gzipSync(source)],
  ] as const) {
    const result = await decompressBody(bytes, encoding, signal(), 8_000_000)
    assert.deepEqual(result, source, encoding || '未声明')
  }
})

test('多层 Content-Encoding 按逆序解压，不重复猜测压缩格式', async () => {
  const source = Buffer.from('multi-layer synthetic body')
  const layered = brotliCompressSync(gzipSync(source))
  assert.deepEqual(await decompressBody(layered, 'gzip, br', signal(), 8_000_000), source)
  await assert.rejects(decompressBody(source, 'gzip', signal(), 8_000_000), encodingError('decompression_failed'))
  await assert.rejects(decompressBody(gzipSync(source), 'gzip, gzip, gzip, gzip', signal(), 8_000_000), encodingError('unsupported_encoding'))
})

test('未知或损坏压缩格式明确失败，不返回压缩字节', async () => {
  await assert.rejects(decompressBody(Buffer.from('plain'), 'compress', signal(), 8_000_000), encodingError('unsupported_encoding'))
  for (const encoding of ['gzip', 'br', 'deflate']) {
    await assert.rejects(decompressBody(Buffer.from([1, 2, 3, 4, 5]), encoding, signal(), 8_000_000), encodingError('decompression_failed'))
  }
})

test('解压后大小独立受限，预取消立即释放且不产出正文', async () => {
  const compressed = gzipSync(Buffer.alloc(4096, 97))
  await assert.rejects(decompressBody(compressed, 'gzip', signal(), 128), encodingError('page_too_large'))
  const controller = new AbortController()
  const reason = new Error('独立测试取消')
  controller.abort(reason)
  await assert.rejects(decompressBody(compressed, 'gzip', controller.signal, 8_000_000), error => error === reason)
})

test('BOM 优先于 HTTP charset，覆盖 UTF-8 与 UTF-16LE/BE', () => {
  const utf8 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('中文 UTF-8')])
  assert.equal(decodeTextBody(utf8, 'text/plain; charset=gbk').text, '中文 UTF-8')
  assert.equal(decodeTextBody(utf8, 'text/plain; charset=gbk').charset, 'utf-8')
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文 UTF-16', 'utf16le')])
  assert.equal(decodeTextBody(le, 'text/plain').text, '中文 UTF-16')
  assert.equal(decodeTextBody(le, 'text/plain').charset, 'utf-16le')
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from([0x4e, 0x2d, 0x65, 0x87])])
  assert.equal(decodeTextBody(be, 'text/plain').text, '中文')
  assert.equal(decodeTextBody(be, 'text/plain').charset, 'utf-16be')
})

test('HTTP charset 还原 GBK、GB18030、Big5、UTF-16 和常见西文编码', () => {
  const cases = [
    ['gbk', '中文网页', 'd6d0cec4cdf8d2b3'],
    ['gb18030', '中文网页', 'd6d0cec4cdf8d2b3'],
    ['gb18030', '😀', '9439fc36'],
    ['big5', '中文網頁', 'a4a4a4e5baf4adb6'],
    ['utf-16le', '中文', '2d4e8765'],
    ['utf-16be', '中文', '4e2d6587'],
    ['windows-1252', 'Price €5', '5072696365208035'],
    ['iso-8859-1', 'Price €5', '5072696365208035'],
  ] as const
  for (const [charset, expected, hex] of cases) {
    const decoded = decodeTextBody(Buffer.from(hex, 'hex'), `text/plain; charset=${charset}`)
    assert.equal(decoded.text, expected, charset)
  }
})

test('HTML 头部 meta charset 仅在无 HTTP charset 时有界探测', () => {
  const prefix = Buffer.from('<html><head><meta charset="gbk"></head><body>', 'ascii')
  const body = Buffer.from('d6d0cec4cdf8d2b3', 'hex')
  const decoded = decodeTextBody(Buffer.concat([prefix, body, Buffer.from('</body></html>')]), 'text/html')
  assert.equal(decoded.charset, 'gbk')
  assert.match(decoded.text, /中文网页/)
  const httpEquiv = Buffer.concat([
    Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=big5">', 'ascii'),
    Buffer.from('a4a4a4e5baf4adb6', 'hex'),
  ])
  assert.match(decodeTextBody(httpEquiv, 'text/html').text, /中文網頁/)
  const utf8 = Buffer.concat([Buffer.from('<meta charset="gbk"><p>', 'ascii'), Buffer.from('中文'), Buffer.from('</p>')])
  assert.equal(decodeTextBody(utf8, 'text/html; charset=utf-8').charset, 'utf-8')
  assert.match(decodeTextBody(utf8, 'text/html; charset=utf-8').text, /中文/)
})

test('未知字符集与压缩错误分型，纯文本不扫描 meta', () => {
  assert.throws(() => decodeTextBody(Buffer.from('abc'), 'text/plain; charset=x-unknown'), encodingError('unsupported_encoding'))
  const plain = Buffer.from('<meta charset="gbk">Price \x80', 'latin1')
  const decoded = decodeTextBody(plain, 'text/plain')
  assert.equal(decoded.charset, 'utf-8')
  assert.notEqual(decoded.text.includes('€'), true)
})
