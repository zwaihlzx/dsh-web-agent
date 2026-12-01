import assert from 'node:assert/strict'
import test from 'node:test'
import { createWebTools } from '../src/web/tools.ts'

test('web_fetch 在截断前通过 onRead 回调完整正文', async () => {
  const seen: { url: string; text: string }[] = []
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture',
    onRead: raw => seen.push({ url: raw.url, text: raw.text }),
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'text/html', text: `<title>T</title><p>${'正文'.repeat(5000)}</p>` },
  })
  await fetchPage.execute({ url: 'https://example.com/long' }, { signal: new AbortController().signal })
  assert.equal(seen.length, 1)
  assert.ok(seen[0].text.length > 6000) // 未被 pageJson 截断
})
