import assert from 'node:assert/strict'
import test from 'node:test'
import { extractPageImages, createImageSource, type ImageBytes } from '../src/web/images.ts'
import { ToolExecutionError } from '../src/core/tools/execution-error.ts'

const poster: ImageBytes = { bytes: Buffer.from('png-bytes'), mediaType: 'image/png', finalUrl: '' }

test('提取同源 img 且拒绝 data URI 与无白名单跨域', () => {
  const html = `
    <html><body>
      <img src="/a.png" alt="海报A">
      <img src="data:image/png;base64,xx" alt="内联">
      <img src="https://cdn.example.com/b.png" alt="CDN图">
      <img data-src="/lazy.png" alt="懒加载">
      <picture><source srcset="/hi.png 2x, /lo.png 1x"><img src="/fallback.png" alt="srcset"></picture>
    </body></html>`
  const page = 'https://site.example/post/1'
  const same = extractPageImages(html, page, [])
  assert.deepEqual(same.map(i => i.url), [
    'https://site.example/a.png',
    'https://site.example/lazy.png',
    'https://site.example/fallback.png',
    'https://site.example/hi.png',
  ])
  assert.equal(same[0].alt, '海报A')
  assert.equal(same[1].alt, '懒加载')
  const withCdn = extractPageImages(html, page, ['cdn.example.com'])
  assert.ok(withCdn.some(i => i.url === 'https://cdn.example.com/b.png'))
})

test('候选图片去重且最多保留 12 张、alt 截断到 200 字符', () => {
  const html = Array.from({ length: 15 }, (_, i) => `<img src="/p${i}.png" alt="${'长'.repeat(250)}${i}">`).join('')
  const images = extractPageImages(html, 'https://site.example/', [])
  assert.equal(images.length, 12)
  assert.ok(images.every(i => i.alt.length <= 201))
})

test('createImageSource 下载成功映射 ImageBytes', async () => {
  const requested: string[] = []
  const readImage = async (url: string): Promise<ImageBytes> => {
    requested.push(url)
    return { bytes: poster.bytes, mediaType: 'image/png', finalUrl: url }
  }
  const source = createImageSource({
    readImage,
    readPage: async url => ({ url, status: 200, contentType: 'text/plain', text: '' }),
  })
  const ok = await source.fetch('https://site.example/p.png', new AbortController().signal)
  assert.equal(ok.mediaType, 'image/png')
  assert.deepEqual(requested, ['https://site.example/p.png'])
})

test('robots 禁止的图片源拒绝下载并缓存结论', async () => {
  const readImage = async (url: string): Promise<ImageBytes> => ({ bytes: poster.bytes, mediaType: 'image/png', finalUrl: url })
  const robotsPages: string[] = []
  const source = createImageSource({
    readImage,
    readPage: async (url) => {
      robotsPages.push(url)
      return { url, status: 200, contentType: 'text/plain', text: 'User-agent: *\nDisallow: /img/\n' }
    },
  })
  await assert.rejects(
    source.fetch('https://site.example/img/p.png', new AbortController().signal),
    (error: unknown) => error instanceof ToolExecutionError && /robots/.test(error.message),
  )
  await assert.rejects(
    source.fetch('https://site.example/img/p2.png', new AbortController().signal),
    (error: unknown) => error instanceof ToolExecutionError && /robots/.test(error.message),
  )
  const signal = new AbortController().signal
  const allowed = await source.fetch('https://site.example/public/p.png', signal)
  assert.equal(allowed.finalUrl, 'https://site.example/public/p.png')
  assert.equal(robotsPages.length, 1, 'robots 文件按 origin 缓存，每条路径重新判定')
})

test('下载失败(网络错误)归为 image_fetch_failed', async () => {
  const source = createImageSource({
    readImage: async () => { throw new Error('socket hang up') },
    readPage: async url => ({ url, status: 200, contentType: 'text/plain', text: '' }),
  })
  await assert.rejects(
    source.fetch('https://site.example/p.png', new AbortController().signal),
    (error: unknown) => error instanceof ToolExecutionError && error.code === 'image_fetch_failed',
  )
})

test('图片跳转重新检查目标域名与 robots', async () => {
  const next = new URL('https://cdn.example.com/private/p.png')
  const readImage = async (_url: string, _signal: AbortSignal, check: (target: URL) => Promise<void>) => {
    await check(next)
    return { ...poster, finalUrl: next.href }
  }
  const readPage = async (url: string) => ({
    url, status: 200, contentType: 'text/plain',
    text: url.includes('cdn.example.com') ? 'User-agent: *\nDisallow: /private/' : '',
  })
  const signal = new AbortController().signal
  await assert.rejects(createImageSource({ readImage, readPage }).fetch('https://site.example/p.png', signal), /未授权/)
  await assert.rejects(
    createImageSource({ readImage, readPage, allowHosts: [next.hostname] }).fetch('https://site.example/p.png', signal),
    /robots/,
  )
})
