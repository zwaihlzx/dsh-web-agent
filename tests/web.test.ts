import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Agent } from '../src/core/index.ts'
import type { Llm } from '../src/core/index.ts'
import { terminalText } from '../src/cli.ts'
import { extractPage, pageJson, robotsAllows } from '../src/web/content.ts'
import { isPublicAddress, publicUrl, readJsonResponse, readPublicPage } from '../src/web/http.ts'
import { createWebTools } from '../src/web/tools.ts'
import { dedupeResults, duckDuckGoSearch, searchCandidateHint, searchResultKey } from '../src/web/search-results.ts'
import { ToolExecutionError } from '../src/core/tools/execution-error.ts'

const context = () => ({ signal: new AbortController().signal })
const pageUrl = 'https://example.com/docs'
const fixturePage = async (url: string) => ({ url, status: url.endsWith('/robots.txt') ? 404 : 200, contentType: 'text/html', text: '<title>测试文档</title><p>可核查的正文。</p>' })
const fixtureSearch: typeof fetch = async () => Response.json({ results: [{ title: '测试文档', url: pageUrl, content: '搜索摘要' }] })
const tools = () => createWebTools({ apiKey: 'fixture-key', searchFetch: fixtureSearch, readPage: fixturePage })

test('URL 与 IP 校验拒绝本机、私网、映射地址和非标准入口', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '100.64.0.1', '192.0.2.1', '::1', 'fc00::1', '::ffff:8.8.8.8', '2001:db8::1', '2002:7f00:1::']) {
    assert.equal(isPublicAddress(address), false, address)
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true, address)
  // The upper half of the IPv4 space (128–255 first octet) is still global unicast: a 0.0.0.0/1
  // whitelist would wrongly reject public resolvers and most non-US hosts. Reserved ranges stay blocked.
  for (const address of ['142.250.190.46', '128.101.101.101', '203.107.1.1', '192.178.5.60']) {
    assert.equal(isPublicAddress(address), true, address)
  }
  for (const url of ['file:///tmp/a', 'http://localhost/a', 'http://foo.localhost/', 'http://127.1/', 'http://0x7f000001/', 'https://[::1]/', 'https://name:password@example.com/', 'https://example.com:8888/', 'https://example.com/' + 'a'.repeat(2050)]) {
    assert.throws(() => publicUrl(url), url)
  }
  assert.equal(publicUrl(pageUrl + '#section').href, pageUrl)
  assert.throws(() => publicUrl('https://example.com/' + '中'.repeat(300)), /规范化/)
})

test('正文提取清除脚本和导航，解码实体并保留正文', () => {
  const page = extractPage('<title>A &amp; B</title><nav>导航</nav><script>secret()</script><style>.x{}</style><main><h1>标题</h1><p>正文&nbsp;&#20013;&#x6587; &lt;示例&gt;</p></main>', pageUrl)
  assert.equal(page.title, 'A & B')
  assert.match(page.text, /正文 中文 <示例>/)
  assert.doesNotMatch(page.text, /secret|导航|\.x/)
})

test('非公网页面地址只跳过链接提取，正文仍可读取', () => {
  const page = extractPage('<title>本机</title><a href="/x">栏目</a><p>正文</p>', 'http://127.0.0.1/')
  assert.equal(page.title, '本机')
  assert.match(page.text, /正文/)
  assert.deepEqual(page.links, [])
})

test('长网页在 JSON 序列化前缩短，转义字符不损坏结构', () => {
  const anchors = Array.from({ length: 40 }, (_, i) => `<a href="/${i}/${'x'.repeat(1200)}">栏目 ${i}</a>`).join('')
  const { links } = extractPage(anchors, pageUrl)
  const output = pageJson({ url: pageUrl, title: '测试', text: '\u0001"\\'.repeat(20_000), links })
  assert(output.length <= 12_000)
  const result = JSON.parse(output)
  assert.equal(result.truncated, true)
  assert.equal(result.url, pageUrl)
  assert(result.text.length > 0)
  assert.equal(result.links.length, 1)
})

test('链接过多时先保留正文并丢弃链接，返回标记而不死循环', () => {
  const links = Array.from({ length: 20 }, (_, i) => ({ label: `栏目 ${i}`, url: `https://example.com/${i}/${'x'.repeat(700)}` }))
  const output = pageJson({ url: pageUrl, title: '测试', text: '正文'.repeat(100), links })
  assert(output.length <= 12_000)
  const result = JSON.parse(output)
  assert.equal(result.linksTruncated, true)
  assert.equal(result.links, undefined)
  assert.equal(result.text, '正文'.repeat(100))
})

test('正文超过 6000 字符但未超字节上限时，6000 之后的关键段落不丢失', () => {
  const marker = '关键段落在这后面 7443'
  const output = pageJson({ url: pageUrl, title: '', text: 'x'.repeat(8000) + marker })
  const result = JSON.parse(output)
  assert.match(result.text, /关键段落在这后面 7443/)
  assert.equal(result.truncated, false)
})

test('PDF 页码只包含实际返回正文的页面，包括 JSON 大小限制后的结果', () => {
  const header = (page: number) => `[PDF 第 ${page} 页]\n`
  for (const text of ['长'.repeat(13000 - header(1).length - 2 - header(2).length), '\u0001'.repeat(3000)]) {
    const output = pageJson({ url: pageUrl, title: '', pages: [{ page: 1, text }, { page: 2, text: '后续内容' }] })
    assert(output.length <= 12_000)
    const result = JSON.parse(output)
    assert.equal(result.truncated, true)
    assert.deepEqual(result.pages, [1])
    assert(result.text.startsWith(header(1)))
    assert.doesNotMatch(result.text, /后续内容/)
  }
})

test('robots 使用匹配组、最长路径和 Allow 优先，支持通配符', () => {
  const robots = 'User-agent: *\nDisallow: /private\nAllow: /private/open\nDisallow: /*.pdf$'
  assert.equal(robotsAllows(robots, new URL('https://example.com/private/a')), false)
  assert.equal(robotsAllows(robots, new URL('https://example.com/private/open/a')), true)
  assert.equal(robotsAllows(robots, new URL('https://example.com/file.pdf')), false)
  assert.equal(robotsAllows('User-agent: *\nDisallow: /\nUser-agent: dsh-web-agent\nAllow: /', new URL(pageUrl)), true)
  assert.equal(robotsAllows('User-agent: *\nDisallow: /x\nAllow: /x', new URL('https://example.com/x')), true)
  assert.equal(robotsAllows('User-agent: *\nDisallow: /private', new URL('https://example.com/%70rivate')), false)
  assert.equal(robotsAllows('User-agent: *\nDisallow: /中文', new URL('https://example.com/中文')), false)
  assert.equal(robotsAllows('User-agent: dsh-web-agent\nDisallow:\nUser-agent: *\nDisallow: /', new URL(pageUrl)), true)
})

test('robots 通配符支持空匹配、结尾锚定和字面量符号，匹配片段不重叠', () => {
  const cases: [string, string, boolean][] = [
    ['/a*b$', '/ab', false],
    ['/a*b$', '/axby', true],
    ['/a*ab$', '/ab', true],
    ['/a*ab$', '/aab', false],
    ['/a**b$', '/axxb', false],
    ['/a*', '/a', false],
    ['/a*$', '/abc', false],
    ['/a$', '/abc', true],
    ['/a*b*c$', '/aXbYc', false],
    ['/a*b*c$', '/aXcYb', true],
    ['/a.b$', '/axb', true],
    ['/a.b$', '/a.b', false],
    ['/*file$', '/file/file', false],
  ]
  for (const [rule, path, allowed] of cases) {
    assert.equal(robotsAllows(`User-agent: *\nDisallow: ${rule}`, new URL(`https://example.com${path}`)), allowed, rule + path)
  }
})

test('robots 大量通配符的失败匹配不会阻塞进程', () => {
  const source = new URL('../src/web/content.ts', import.meta.url).href
  const code = `import assert from 'node:assert/strict'
    import { robotsAllows } from ${JSON.stringify(source)}
    const policy = 'User-agent: *\\nDisallow: /' + 'a*'.repeat(24) + 'b$'
    assert.equal(robotsAllows(policy, new URL('https://example.com/' + 'a'.repeat(40))), true)`
  execFileSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 2000, stdio: 'pipe' })
})

test('搜索校验参数、发送固定预算请求，过滤危险链接并限制四次搜索', async () => {
  let calls = 0
  const [search] = createWebTools({ apiKey: 'fixture-key', searchFetch: async (url, init) => {
    calls++
    assert.equal(url, 'https://api.tavily.com/search')
    const body = JSON.parse(String(init?.body))
    assert(['Agent', '其它问题', '第三个问题', '第四个问题', '第五个问题'].includes(String(body.query)))
    assert.equal(body.max_results, 8)
    assert.equal(body.search_depth, 'basic')
    assert.equal(init?.redirect, 'error')
    return Response.json({ results: [{ url: pageUrl, title: '好链接', content: '摘要'.repeat(1000) }, { url: 'http://127.0.0.1/' }] })
  } })
  await assert.rejects(search.execute({ query: ' ' }, context()), /query/)
  const result = JSON.parse(await search.execute({ query: ' Agent ' }, context()))
  assert.equal(result.results.length, 1)
  assert(result.results[0].snippet.length <= 900)
  assert.equal(await search.execute({ query: 'Agent' }, context()), JSON.stringify(result))
  await search.execute({ query: '其它问题' }, context())
  await search.execute({ query: '第三个问题' }, context())
  await search.execute({ query: '第四个问题' }, context())
  await assert.rejects(search.execute({ query: '第五个问题' }, context()), /上限 4/)
  assert.equal(calls, 4)
})

test('搜索空结果降级 DuckDuckGo，HTTP 错误、格式错误和缺少密钥明确处理', async () => {
  const [empty] = createWebTools({ apiKey: 'fixture-key', searchFetch: async () => Response.json({ results: [] }), duckDuckGo: async () => [] })
  assert.deepEqual(JSON.parse(await empty.execute({ query: 'Agent' }, context())).results, [])
  const [missing] = createWebTools({ apiKey: '' })
  await assert.rejects(missing.execute({ query: 'Agent' }, context()), /TAVILY_API_KEY/)
  const [auth] = createWebTools({ apiKey: 'fixture-key', searchFetch: async () => new Response('private', { status: 401 }), duckDuckGo: async () => [] })
  await assert.rejects(auth.execute({ query: 'Agent' }, context()), /HTTP 401/)
  for (const response of [Response.json({ wrong: [] }), Response.json(null)]) {
    const [search] = createWebTools({ apiKey: 'fixture-key', searchFetch: async () => response, duckDuckGo: async () => [] })
    assert.deepEqual(JSON.parse(await search.execute({ query: 'Agent' }, context())).results, [])
  }
})

test('搜索结果按归一化地址去重，维基语言版本视为同一来源', () => {
  const base = 'https://zh.wikipedia.org'
  assert.equal(searchResultKey(`${base}/zh/孙宇晨`), searchResultKey(`${base}/zh-hans/孙宇晨`))
  assert.equal(searchResultKey(`${base}/zh/孙宇晨`), searchResultKey(`${base}/zh-cn/孙宇晨`))
  assert.notEqual(searchResultKey(`${base}/zh/孙宇晨`), searchResultKey(`${base}/en/Sun_Yuchen`))
  assert.equal(searchResultKey('https://www.example.com/a/?utm_source=x#top'), searchResultKey('https://example.com/a'))
  assert.notEqual(searchResultKey('https://example.com/a'), searchResultKey('https://example.com/b'))
  // 实测同一篇世界新闻网文章被 Tavily 返回两次，第二条多带 from=wj_rankbreaknews。
  const article = 'https://www.worldjournal.com/wj/story/121344/9722873'
  assert.equal(searchResultKey(`${article}?zh-cn=`), searchResultKey(`${article}?from=wj_rankbreaknews&zh-cn=`))
  const results = [
    { title: '孙', url: `${article}?zh-cn=`, snippet: 'a' },
    { title: '孙', url: `${article}?from=wj_rankbreaknews&zh-cn=`, snippet: 'b' },
    { title: '甲', url: `${base}/zh/甲`, snippet: 'c' },
    { title: '甲', url: `${base}/zh-hans/甲`, snippet: 'd' },
    { title: '甲', url: `${base}/zh-cn/甲`, snippet: 'e' },
    { title: '一', url: 'https://example.com/one', snippet: 'f' },
    { title: '二', url: 'https://example.org/two', snippet: 'g' },
  ]
  assert.deepEqual(dedupeResults(results, 3).map(result => result.url), [`${article}?zh-cn=`, `${base}/zh/甲`, 'https://example.com/one'])
  assert.equal(dedupeResults(results, 10).length, 4)
})

test('搜索候选标注结果页与站内搜索页，正文页不标注', () => {
  assert.equal(searchCandidateHint('https://www.bing.com/search?q=%E5%AD%99%E5%AE%87%E6%99%A8'), '搜索引擎结果页')
  assert.equal(searchCandidateHint('https://www.google.com/search?q=test'), '搜索引擎结果页')
  assert.equal(searchCandidateHint('https://zh.moegirl.org.cn/index.php?search=x&title=Special:搜索&fulltext=1'), '站内搜索页')
  assert.equal(searchCandidateHint('https://zh.moegirl.org.cn/wiki/Special:搜索'), '站内搜索页')
  assert.equal(searchCandidateHint('https://news.example.com/article/123'), undefined)
  assert.equal(searchCandidateHint('https://www.bing.com/news/article/123'), undefined)
})

test('搜索结果输出带 hint，正文候选不受影响', async () => {
  const [search] = createWebTools({ apiKey: 'fixture-key', searchFetch: async () => Response.json({ results: [
    { title: 'Bing', url: 'https://www.bing.com/search?q=x', content: '结果页' },
    { title: '正文', url: 'https://example.com/article', content: '正文页' },
  ] }) })
  const result = JSON.parse(await search.execute({ query: '测试' }, context()))
  assert.equal(result.results[0].hint, '搜索引擎结果页')
  assert.equal(result.results[1].hint, undefined)
})

test('搜索去重维基语言变体并拒绝本机地址，缓存命中不重复请求也不扣次数', async () => {
  let calls = 0
  const payload = { results: [
    { title: '甲', url: 'https://zh.wikipedia.org/zh/甲', content: 'a' },
    { title: '甲', url: 'https://zh.wikipedia.org/zh-hans/甲', content: 'b' },
    { title: '甲', url: 'https://zh.wikipedia.org/zh-cn/甲', content: 'c' },
    { title: '一', url: 'https://example.com/one', content: 'd' },
    { title: '二', url: 'https://example.org/two', content: 'e' },
    { title: '本机', url: 'http://127.0.0.1/private' },
  ] }
  const [search] = createWebTools({ apiKey: 'fixture-key', searchFetch: async (_url, init) => {
    calls++
    assert.equal(JSON.parse(String(init?.body)).max_results, 8)
    return Response.json(payload)
  } })
  const raw = await search.execute({ query: '甲' }, context())
  const output = JSON.parse(raw)
  assert.deepEqual(output.results.map((result: { url: string }) => result.url), [new URL('https://zh.wikipedia.org/zh/甲').href, 'https://example.com/one', 'https://example.org/two'])
  assert.equal(await search.execute({ query: ' 甲 ' }, context()), raw)
  assert.equal(calls, 1)
  await search.execute({ query: '乙' }, context())
})

test('搜索支持 timeRange，透传 time_range 并按时间条件区分缓存', async () => {
  const calls: { timeRange?: string }[] = []
  const [search] = createWebTools({ apiKey: 'fixture-key', searchFetch: async (_url, init) => {
    calls.push({ timeRange: JSON.parse(String(init?.body)).time_range as string | undefined })
    return Response.json({ results: [{ title: '近', url: pageUrl, content: '近期资料' }] })
  } })
  const raw = await search.execute({ query: '发射', timeRange: 'year' }, context())
  assert.equal(JSON.parse(raw).timeRange, 'year')
  assert.equal(calls[0].timeRange, 'year')
  assert.equal(await search.execute({ query: '发射', timeRange: 'year' }, context()), raw)
  assert.equal(calls.length, 1)
  await search.execute({ query: '发射', timeRange: 'month' }, context())
  assert.equal(calls.length, 2)
  assert.equal(calls[1].timeRange, 'month')
  await assert.rejects(search.execute({ query: '发射', timeRange: 'decade' }, context()), /day\/week\/month\/year/)
})

test('渲染兜底：静态连接失败时仅试点域名触发，且每实例最多一次', async () => {
  let renders = 0
  const renderFetch: typeof fetch = async (url) => {
    renders++
    assert.equal(url, 'https://r.jina.ai/https://example.com/a')
    return new Response('Title: 渲染标题\nURL Source: https://example.com/a\n\nMarkdown Content:\n渲染出的正文。')
  }
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture',
    readPage: (url: string) => url.endsWith('/robots.txt')
      ? Promise.resolve({ url, status: 404, contentType: '', text: '' })
      : Promise.reject(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })),
    renderer: { allowHosts: ['example.com'], fetch: renderFetch },
  })
  const context = { signal: new AbortController().signal }
  const result = JSON.parse(await fetchPage.execute({ url: 'https://example.com/a' }, context))
  assert.equal(result.rendered, true)
  assert.equal(result.title, '渲染标题')
  assert.match(result.text, /渲染出的正文/)
  assert.equal(renders, 1)
  await assert.rejects(fetchPage.execute({ url: 'https://example.com/b' }, context), (error: unknown) => (error as { code?: string }).code === 'read_failed')
  assert.equal(renders, 1)
})

test('渲染兜底不用于非试点域名', async () => {
  let renders = 0
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture',
    readPage: (url: string) => url.endsWith('/robots.txt')
      ? Promise.resolve({ url, status: 404, contentType: '', text: '' })
      : Promise.reject(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })),
    renderer: { allowHosts: ['other.com'], fetch: async () => { renders++; return new Response('x') } },
  })
  await assert.rejects(fetchPage.execute({ url: 'https://example.com/a' }, context()), (error: unknown) => (error as { code?: string }).code === 'read_failed')
  assert.equal(renders, 0)
})

test('渲染兜底在静态正文为空时补出正文', async () => {
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture',
    readPage: (url: string) => url.endsWith('/robots.txt')
      ? Promise.resolve({ url, status: 404, contentType: '', text: '' })
      : Promise.resolve({ url, status: 200, contentType: 'text/html', text: '<title>壳</title><script>var x=1;</script>' }),
    renderer: { allowHosts: ['example.com'], fetch: async () => new Response('Title: 真实标题\nURL Source: https://example.com/a\n\nMarkdown Content:\n真实正文。') },
  })
  const result = JSON.parse(await fetchPage.execute({ url: 'https://example.com/a' }, context()))
  assert.equal(result.rendered, true)
  assert.match(result.text, /真实正文/)
})

test('渲染结果来源与已检查地址不一致时不保存证据', async () => {
  let saved = false
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture',
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'text/html', text: '<title>壳</title>' },
    renderer: { allowHosts: ['example.com'], fetch: async () => new Response(
      'Title: 其他资料\nURL Source: https://example.com/other\n\nMarkdown Content:\n其他正文。\nURL Source: https://example.com/a',
    ) },
    onRead() { saved = true },
  })
  await assert.rejects(fetchPage.execute({ url: 'https://example.com/a' }, context()), /没有可读取的静态正文/)
  assert.equal(saved, false)
})

test('搜索按状态码分类错误，5xx 重试一次后恢复', async () => {
  let calls = 0
  const [flaky] = createWebTools({ apiKey: 'fixture-key', searchFetch: async () => {
    calls++
    return calls === 1 ? new Response('down', { status: 503 }) : Response.json({ results: [] })
  }, duckDuckGo: async () => [] })
  assert.deepEqual(JSON.parse(await flaky.execute({ query: '甲' }, context())).results, [])
  assert.equal(calls, 2)
  const [down] = createWebTools({ apiKey: 'fixture-key', searchFetch: async () => new Response('', { status: 502 }) })
  await assert.rejects(down.execute({ query: '甲' }, context()), (error: unknown) => error instanceof ToolExecutionError && error.code === 'search_unavailable')
  const [limited] = createWebTools({ apiKey: 'fixture-key', searchFetch: async () => new Response('', { status: 429 }) })
  await assert.rejects(limited.execute({ query: '甲' }, context()), (error: unknown) => error instanceof ToolExecutionError && error.code === 'search_rate_limited')
  const [denied] = createWebTools({ apiKey: 'fixture-key', searchFetch: async () => new Response('', { status: 401 }) })
  await assert.rejects(denied.execute({ query: '甲' }, context()), (error: unknown) => error instanceof ToolExecutionError && error.code === 'search_auth_failed')
})

test('搜索响应在流式读取时限制大小', async () => {
  await assert.rejects(readJsonResponse(new Response('x'.repeat(100)), 20), /大小限制/)
})

test('搜索返回 HTTP 错误时取消响应流，保留状态错误', async () => {
  let cancelled = false
  const response = new Response(new ReadableStream({ cancel() { cancelled = true } }), { status: 429 })
  await assert.rejects(readJsonResponse(response), /HTTP 429/)
  assert.equal(cancelled, true)
})

test('抓取检查 robots，返回正文，拒绝超出次数', async () => {
  const [, fetchPage] = tools()
  const result = JSON.parse(await fetchPage.execute({ url: pageUrl }, context()))
  assert.equal(result.title, '测试文档')
  assert.equal(result.text, '可核查的正文。')
  assert.equal(result.truncated, false)
  for (let i = 2; i <= 5; i++) await fetchPage.execute({ url: `${pageUrl}?page=${i}` }, context())
  await assert.rejects(fetchPage.execute({ url: `${pageUrl}?page=6` }, context()), /上限 5/)
})

test('逻辑读取诊断区分扣额、物理正文请求、传输提取和有效正文', async () => {
  const diagnostics: import('../src/web/usage.ts').WebReadDiagnostic[] = []
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture-key', readPage: fixturePage,
    onDiagnostic: diagnostic => diagnostics.push(diagnostic),
  })
  const output = await fetchPage.execute({ url: pageUrl }, context())
  assert.equal(diagnostics.length, 1)
  assert.deepEqual(diagnostics[0], {
    outcome: 'success', charged: true, transportSuccess: true, extractionSuccess: true, usable: true,
    physicalRequests: 1, retries: 0, redirects: 0, cacheShortCircuits: 0,
    fallbackAttempts: 0, fallbackSuccess: 0, durationMs: diagnostics[0].durationMs,
    returnedChars: output.length, lastStage: 'complete',
    stageDurationsMs: { extract: diagnostics[0].stageDurationsMs?.extract },
  })
  assert.equal(typeof diagnostics[0].durationMs, 'number')
  assert.equal(typeof diagnostics[0].stageDurationsMs?.extract, 'number')
})

test('读取超时诊断保留 HTTP 最后阶段，不误报为外层取消', async () => {
  const diagnostics: import('../src/web/usage.ts').WebReadDiagnostic[] = []
  const [, slow] = createWebTools({
    apiKey: 'fixture-key', readTimeoutMs: 20,
    onDiagnostic: diagnostic => diagnostics.push(diagnostic),
    readPage: (url, signal, _allowFakeIp, observer) => {
      if (url.endsWith('/robots.txt')) return Promise.resolve({ url, status: 404, contentType: '', text: '' })
      observer?.({ stage: 'download', phase: 'start' })
      return new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  })
  await assert.rejects(slow.execute({ url: pageUrl }, context()), errorCode('read_timeout'))
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].outcome, 'timeout')
  assert.equal(diagnostics[0].code, 'read_timeout')
  assert.equal(diagnostics[0].lastStage, 'download')
})

test('正文连接瞬断时重试一次，成功且不额外消耗读取次数', async () => {
  let pageCalls = 0
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
    pageCalls++
    if (pageCalls === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    return { url, status: 200, contentType: 'text/html', text: '<title>重试成功</title><main>正文可读。</main>' }
  } })
  const result = JSON.parse(await fetchPage.execute({ url: pageUrl }, context()))
  assert.equal(result.text, '正文可读。')
  assert.equal(pageCalls, 2)
  for (let i = 2; i <= 5; i++) await fetchPage.execute({ url: `${pageUrl}?page=${i}` }, context())
  await assert.rejects(fetchPage.execute({ url: `${pageUrl}?page=6` }, context()), /上限 5/)
})

test('非连接类错误不重试，避免为确定性失败多花预算', async () => {
  let pageCalls = 0
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
    pageCalls++
    throw new Error('网页字符编码不受支持')
  } })
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), /字符编码/)
  assert.equal(pageCalls, 1)
})

test('TLS 握手前断连不重试，并记录为连接失败', async () => {
  let pageCalls = 0
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
    pageCalls++
    throw Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' })
  } })
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), (error: unknown) => {
    const typed = error as { code?: string; message?: string }
    return typed.code === 'read_failed' && /连接失败/.test(typed.message ?? '')
  })
  assert.equal(pageCalls, 1)
})

test('重复读取被 robots 明确禁止的同一 URL 时直接短路', async () => {
  let robotsCalls = 0
  let attempts = 0
  const [, fetchPage] = createWebTools({
    apiKey: 'fixture-key',
    onAttempt: () => attempts++,
    readPage: async (url) => {
      if (url.endsWith('/robots.txt')) {
        robotsCalls++
        return { url, status: 200, contentType: 'text/plain', text: 'User-agent: *\nDisallow: /private' }
      }
      throw new Error('被禁止的地址不应读取正文')
    },
  })
  const url = 'https://example.com/private/report'
  await assert.rejects(fetchPage.execute({ url }, context()), errorCode('site_blocked'))
  await assert.rejects(fetchPage.execute({ url }, context()), errorCode('site_blocked'))
  assert.equal(robotsCalls, 1)
  assert.equal(attempts, 1)
})

test('robots 同源跳转跟随，返回规则后按规则判定', async () => {
  const requests: string[] = []
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    requests.push(url)
    if (url === 'https://example.com/robots.txt') {
      return { url: 'https://example.com/robots-moved.txt', status: 301, contentType: '', text: '' }
    }
    if (url === 'https://example.com/robots-moved.txt') {
      return { url, status: 200, contentType: 'text/plain', text: 'User-agent: *\nAllow: /' }
    }
    return { url, status: 200, contentType: 'text/html', text: '<main>正文可读。</main>' }
  } })
  const result = JSON.parse(await fetchPage.execute({ url: pageUrl }, context()))
  assert.equal(result.text, '正文可读。')
  assert.deepEqual(requests, ['https://example.com/robots.txt', 'https://example.com/robots-moved.txt', pageUrl])
})

test('robots 跨源跳转跟随，最终 404 视为无规则放行', async () => {
  const requests: string[] = []
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    requests.push(url)
    if (url === 'https://example.com/robots.txt') {
      return { url: 'https://other.example/robots.txt', status: 301, contentType: '', text: '' }
    }
    if (url === 'https://other.example/robots.txt') {
      return { url, status: 404, contentType: '', text: '' }
    }
    return { url, status: 200, contentType: 'text/html', text: '<main>正文可读。</main>' }
  } })
  const result = JSON.parse(await fetchPage.execute({ url: pageUrl }, context()))
  assert.equal(result.text, '正文可读。')
  assert.deepEqual(requests, ['https://example.com/robots.txt', 'https://other.example/robots.txt', pageUrl])
})

test('robots 跳转超过三次时视为无法确认', async () => {
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async url => ({
    url: `${url}/x`, status: 301, contentType: '', text: '',
  }) })
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), errorCode('site_rules_unavailable'))
})

test('robots 压缩数据不可解码时停止，不把规则视为空或继续读正文', async () => {
  let pageCalls = 0
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    if (url.endsWith('/robots.txt')) throw new ToolExecutionError('decompression_failed', 'robots 压缩数据损坏')
    pageCalls++
    return { url, status: 200, contentType: 'text/html', text: '<main>不应读取</main>' }
  } })
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), errorCode('decompression_failed'))
  assert.equal(pageCalls, 0)
})

test('robots 返回 4xx 时按 RFC 视为无规则，放行', async () => {
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    if (url.endsWith('/robots.txt')) return { url, status: 403, contentType: 'text/html', text: 'forbidden' }
    return { url, status: 200, contentType: 'text/html', text: '<main>公开正文。</main>' }
  } })
  const result = JSON.parse(await fetchPage.execute({ url: pageUrl }, context()))
  assert.equal(result.text, '公开正文。')
})

test('读取失败按 HTTP、正文类型和 PDF 工具分型', async () => {
  const cases = [
    { page: { status: 403, contentType: 'text/html', text: 'denied' }, code: 'access_required' },
    { page: { status: 200, contentType: 'image/png', text: '' }, code: 'unsupported_content_type' },
    { page: { status: 200, contentType: 'text/html', text: '<script>nothing()</script>' }, code: 'no_static_text' },
  ]
  for (const item of cases) {
    const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url: pageUrl, ...item.page } })
    await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), errorCode(item.code))
  }

  const [, pdfPage] = createWebTools({
    apiKey: 'fixture-key',
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url: 'https://example.com/guide.pdf', status: 200, contentType: 'application/pdf', text: '', pdf: Buffer.from('fixture') },
    readPdf: async () => { throw new Error('读取 PDF 需要安装 pdftotext（Poppler）') },
  })
  await assert.rejects(pdfPage.execute({ url: 'https://example.com/guide.pdf' }, context()), errorCode('pdf_tool_missing'))
})

test('读取官网入口后可用返回的同源栏目链接读取证据', async () => {
  const entry = 'https://example.com/school'
  const home = entry + '/'
  const introduction = home + 'about.htm?tab=staff&sort=asc'
  const html = `<nav>
    <a data-href="fake.htm" href="about.htm?tab=staff&amp;sort=asc#staff"><span>学院简介</span></a>
    <a href='about.htm?tab=staff&amp;sort=asc'>重复入口</a>
    <a href=/faculty.htm>师资队伍</a>
    <a href="#top">本页</a>
    <a href="https://example.org/">外站</a>
    <a href="https://user:pass@example.com/">带凭据</a>
  </nav>
  <!-- <a href="comment.htm">注释</a> -->
  <script>const link = '<a href="script.htm">脚本</a>'</script>
  <main>欢迎访问学院官网</main>`
  const requests: string[] = []
  const [, fetchPage] = createWebTools({ apiKey: 'fixture', readPage: async (url) => {
    requests.push(url)
    if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
    if (url === entry) return { url: home, status: 301, contentType: '', text: '' }
    const text = url === home ? html : '<main>学院现有专任教师 90 人。</main>'
    return { url, status: 200, contentType: 'text/html', text }
  } })
  const homepage = JSON.parse(await fetchPage.execute({ url: entry }, context()))
  assert.deepEqual(homepage.links, [
    { label: '学院简介', url: introduction },
    { label: '师资队伍', url: 'https://example.com/faculty.htm' },
  ])
  const detail = JSON.parse(await fetchPage.execute({ url: homepage.links[0].url }, context()))
  assert.equal(detail.text, '学院现有专任教师 90 人。')
  assert.deepEqual(requests, ['https://example.com/robots.txt', entry, home, introduction])
})

test('robots 明确禁止或服务器错误时拒绝，不重试', async () => {
  let disallowCalls = 0
  const [, disallowed] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    disallowCalls++
    assert(url.endsWith('/robots.txt'))
    return { url, status: 200, contentType: 'text/plain', text: 'User-agent: *\nDisallow: /' }
  } })
  await assert.rejects(disallowed.execute({ url: pageUrl }, context()), /robots/)
  assert.equal(disallowCalls, 1)

  let serverErrorCalls = 0
  const [, serverError] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    serverErrorCalls++
    assert(url.endsWith('/robots.txt'))
    return { url, status: 503, contentType: 'text/plain', text: '' }
  } })
  await assert.rejects(serverError.execute({ url: pageUrl }, context()), /robots/)
  assert.equal(serverErrorCalls, 1)
})

test('同一任务复用已确认的 robots 规则，但仍逐路径检查', async () => {
  let robotsCalls = 0
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    if (url.endsWith('/robots.txt')) {
      robotsCalls++
      return { url, status: 200, contentType: 'text/plain', text: 'User-agent: *\nDisallow: /private' }
    }
    return { url, status: 200, contentType: 'text/html', text: '<main>公开正文。</main>' }
  } })
  const result = JSON.parse(await fetchPage.execute({ url: pageUrl }, context()))
  assert.equal(result.text, '公开正文。')
  await assert.rejects(fetchPage.execute({ url: 'https://example.com/private/report' }, context()), errorCode('site_blocked'))
  assert.equal(robotsCalls, 1)
})

test('无法确认的 robots 规则不进入缓存，下一次仍重新确认', async () => {
  let robotsCalls = 0
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    if (url.endsWith('/robots.txt')) {
      robotsCalls++
      return { url, status: 503, contentType: 'text/plain', text: '' }
    }
    return { url, status: 200, contentType: 'text/html', text: '<main>正文。</main>' }
  } })
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), /HTTP 503/)
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), /HTTP 503/)
  assert.equal(robotsCalls, 2)
})

test('robots 返回 200 但 Content-Type 不是 text/plain 时，仍按正文解析规则', async () => {
  const requests: string[] = []
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    requests.push(url)
    if (url.endsWith('/robots.txt')) {
      return { url, status: 200, contentType: 'text/html', text: 'User-agent: *\nDisallow: /private' }
    }
    return { url, status: 200, contentType: 'text/html', text: '<main>公开正文。</main>' }
  } })
  const result = JSON.parse(await fetchPage.execute({ url: pageUrl }, context()))
  assert.equal(result.text, '公开正文。')
  await assert.rejects(fetchPage.execute({ url: 'https://example.com/private/x' }, context()), errorCode('site_blocked'))
  assert.equal(requests.filter(url => url.endsWith('/robots.txt')).length, 1)
})

test('抓取的跳转、HTTP 错误和非文本页面不会冒充成功', async () => {
  for (const page of [
    { url: 'https://example.org/final', status: 302, contentType: '', text: '' },
    { url: pageUrl, status: 403, contentType: 'text/html', text: 'denied' },
    { url: pageUrl, status: 200, contentType: 'application/pdf', text: 'pdf' },
    { url: pageUrl, status: 200, contentType: 'text/html', text: '<script>nothing()</script>' },
  ]) {
    const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', readPage: async url => url.endsWith('/robots.txt') ? { url, status: 404, contentType: '', text: '' } : page })
    await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), /HTTP 302|HTTP 403|只支持|静态正文/)
  }
})

const redirectTools = (pages: Record<string, { status: number; location?: string; robots?: string }>, onAttempt?: () => void) => {
  const requests: string[] = []
  const [, fetchPage] = createWebTools({ apiKey: 'fixture-key', onAttempt, readPage: async (url) => {
    requests.push(url)
    const page = pages[url]
    if (!page) return { url, status: 404, contentType: 'text/plain', text: '' }
    if (page.robots !== undefined) return { url, status: 200, contentType: 'text/plain', text: page.robots }
    if (page.location) return { url: page.location, status: page.status, contentType: '', text: '' }
    return { url, status: page.status, contentType: 'text/html', text: `<title>${url}</title><p>正文 ${url}</p>` }
  } })
  return { fetchPage, requests }
}

const errorCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code

test('正常跳转在同一次读取内跟随，只计一次尝试并返回实际最终地址', async () => {
  let attempts = 0
  const { fetchPage, requests } = redirectTools({
    'https://example.com/docs': { status: 301, location: 'https://example.com/docs/' },
    'https://example.com/docs/': { status: 200 },
  }, () => attempts++)
  const result = JSON.parse(await fetchPage.execute({ url: pageUrl }, context()))
  assert.equal(result.url, 'https://example.com/docs/')
  assert.equal(result.requestedUrl, pageUrl)
  assert.match(result.text, /正文 https:\/\/example.com\/docs\//)
  assert.equal(attempts, 1)
  assert.deepEqual(requests, ['https://example.com/robots.txt', pageUrl, 'https://example.com/docs/'])
  for (let i = 2; i <= 5; i++) await fetchPage.execute({ url: pageUrl }, context())
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), errorCode('read_limit'))
  assert.equal(attempts, 5)
})

test('跨站跳转重新检查目标站 robots，被禁止时报 redirect_blocked 且不读取目标正文', async () => {
  const { fetchPage, requests } = redirectTools({
    'https://example.com/docs': { status: 302, location: 'https://example.org/private/page' },
    'https://example.org/robots.txt': { status: 200, robots: 'User-agent: *\nDisallow: /private' },
    'https://example.org/private/page': { status: 200 },
  })
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), (error: Error & { code?: string }) =>
    error.code === 'redirect_blocked' && /example\.org\/private\/page/.test(error.message) && /robots/.test(error.message))
  assert.deepEqual(requests, ['https://example.com/robots.txt', pageUrl, 'https://example.org/robots.txt'])
})

test('跳转到私网地址或超过跳转次数时停止，并给出可区分的错误码', async () => {
  const privateTarget = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
    throw new ToolExecutionError('redirect_blocked', '跳转目标禁止抓取本机、私网或保留地址')
  } })[1]
  await assert.rejects(privateTarget.execute({ url: pageUrl }, context()), errorCode('redirect_blocked'))

  const dnsBlocked = createWebTools({ apiKey: 'fixture-key', readPage: async (url) => {
    if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: '', text: '' }
    if (url === pageUrl) return { url: 'https://example.net/a', status: 302, contentType: '', text: '' }
    throw new ToolExecutionError('address_blocked', 'DNS 解析包含非公网地址，已拒绝请求')
  } })[1]
  await assert.rejects(dnsBlocked.execute({ url: pageUrl }, context()), errorCode('redirect_blocked'))

  const { fetchPage } = redirectTools({
    'https://example.com/docs': { status: 302, location: 'https://example.com/a' },
    'https://example.com/a': { status: 302, location: 'https://example.com/b' },
    'https://example.com/b': { status: 302, location: 'https://example.com/c' },
    'https://example.com/c': { status: 302, location: 'https://example.com/d' },
    'https://example.com/d': { status: 200 },
  })
  await assert.rejects(fetchPage.execute({ url: pageUrl }, context()), errorCode('redirect_limit'))
})

test('整次读取超时报 read_timeout，用户取消仍保留取消原因', async () => {
  const hang = (_url: string, signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  const [, slow] = createWebTools({ apiKey: 'fixture-key', readTimeoutMs: 20, readPage: hang })
  await assert.rejects(slow.execute({ url: pageUrl }, context()), errorCode('read_timeout'))
  const controller = new AbortController()
  const [, cancelled] = createWebTools({ apiKey: 'fixture-key', readTimeoutMs: 1000, readPage: hang })
  const pending = cancelled.execute({ url: pageUrl }, { signal: controller.signal })
  controller.abort(new Error('test cancelled'))
  await assert.rejects(pending, /test cancelled/)
})

test('取消信号传到搜索请求，取消后不继续抓取', async () => {
  const controller = new AbortController()
  const [search, fetchPage] = createWebTools({ apiKey: 'fixture-key', searchFetch: async (_url, init) => {
    const signal = init?.signal!
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  } })
  const pending = search.execute({ query: 'Agent' }, { signal: controller.signal })
  controller.abort(new Error('test cancelled'))
  await assert.rejects(pending, /test cancelled/)
  await assert.rejects(fetchPage.execute({ url: pageUrl }, { signal: controller.signal }), /test cancelled/)
  await assert.rejects(readPublicPage(pageUrl, controller.signal), /test cancelled/)
})

test('Agent 接通搜索、抓取和最终回答，过程保留工具消息', async () => {
  const llm: Llm = { async complete({ messages }) {
    const results = messages.filter(m => m.role === 'tool')
    if (!results.length) return { toolCalls: [{ id: 's', name: 'web_search', arguments: { query: 'Agent' } }] }
    if (results.length === 1) return { toolCalls: [{ id: 'f', name: 'web_fetch', arguments: { url: JSON.parse(results[0].content).results[0].url } }] }
    return { content: JSON.parse(results[1].content).text + '\n来源：' + pageUrl }
  } }
  const agent = new Agent({ llm, tools: tools() })
  assert.match(await agent.run('查找并读取资料'), /可核查的正文/)
  const toolResults = agent.session.history().filter(message => message.role === 'tool')
  assert.equal(toolResults.length, 2)
  toolResults.forEach(message => assert.doesNotThrow(() => JSON.parse(message.content)))
})

test('最后一步移除工具，正文全失败时用搜索摘要给出日期', async () => {
  const toolsPerCall: number[] = []
  let calls = 0
  const llm: Llm = { async complete(input) {
    calls++
    toolsPerCall.push(input.tools.length)
    if (calls === 1) return { toolCalls: [{ id: 's1', name: 'web_search', arguments: { query: '2025 年五一 放假 补班' } }] }
    if (calls < 8) return { toolCalls: [{ id: `f${calls}`, name: 'web_fetch', arguments: { url: 'https://example.com/notice' } }] }
    return { content: '2025 年五一 5 月 1 日至 5 日放假，共 5 天；4 月 27 日（星期日）补班。仅据搜索摘要 [来源](https://example.com/notice)' }
  } }
  const [search, fetchPage] = createWebTools({
    apiKey: 'fixture-key',
    searchFetch: async () => Response.json({ results: [{
      title: '2025 年放假安排',
      url: 'https://example.com/notice',
      content: '2025 年五一：5 月 1 日至 5 日放假调休，共 5 天。4 月 27 日（星期日）上班补班。',
    }] }),
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 503, contentType: 'text/html', text: '' },
  })
  const agent = new Agent({ llm, tools: [search, fetchPage] })

  const answer = await agent.run('2025 年五一什么时候放假，哪天补班')

  assert.match(answer, /5 月 1 日至 5 日/)
  assert.match(answer, /4 月 27 日/)
  assert.match(answer, /仅据搜索摘要/)
  assert.equal(calls, 8)
  assert.deepEqual(toolsPerCall.slice(0, 7).every(count => count > 0), true)
  assert.equal(toolsPerCall.at(-1), 0)
})

test('工具失败进入会话，模型能看到失败并说明限制', async () => {
  let calls = 0
  const llm: Llm = { async complete({ messages }) {
    if (!calls++) return { toolCalls: [{ id: 's', name: 'web_search', arguments: { query: 'Agent' } }] }
    assert.match(messages.at(-1)!.content, /HTTP 429/)
    return { content: '搜索失败，无法确认。' }
  } }
  const agent = new Agent({ llm, tools: createWebTools({ apiKey: 'fixture-key', searchFetch: async () => new Response('do not print me', { status: 429 }) }) })
  assert.equal(await agent.run('查询资料'), '搜索失败，无法确认。')
  assert(agent.session.snapshot().some(event => event.payload.type === 'tool/error'))
})

test('CLI 帮助、空问题与缺少配置无需联网，终端控制字符被清除', () => {
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
  assert.match(execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' }), /用法/)
  const env = { ...process.env, DEEPSEEK_API_KEY: '', DEEPSEEK_MODEL: '', TAVILY_API_KEY: '' }
  assert.throws(() => execFileSync(process.execPath, [cli, '问题'], { env, stdio: 'pipe' }), (error: any) => /缺少 DEEPSEEK_API_KEY/.test(error.stderr.toString()))
  assert.throws(() => execFileSync(process.execPath, [cli, ' '], { env: { ...env, DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_MODEL: 'fixture', TAVILY_API_KEY: 'fixture' }, stdio: 'pipe' }), (error: any) => /非空文本/.test(error.stderr.toString()))
  assert.equal(terminalText('\x1b[31m正文\x1b[0m\x07\n来源'), '正文\n来源')
})

test('模型 API 仅对本机 Agent2API 的 /v1 允许 HTTP', () => {
  const args = ['--input-type=module', '-e', "import { loadCliConfig } from './src/cli.ts'; loadCliConfig()"]
  const config = (url: string) => execFileSync(process.execPath, args, {
    env: { DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_MODEL: 'fixture', TAVILY_API_KEY: 'fixture', DEEPSEEK_BASE_URL: url },
    stdio: 'pipe',
  })
  config('http://127.0.0.1:3065/v1')
  config('https://example.invalid/v1')
  for (const url of ['http://example.invalid/v1', 'http://127.0.0.1:3066/v1', 'http://127.0.0.1:3065/v2']) {
    assert.throws(() => config(url), /模型 API 地址/)
  }
})

test('CLI 在等待模型时收到 Ctrl+C 以 130 退出', { timeout: 5000 }, async (t) => {
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
  const preload = `globalThis.fetch = async (_url, init) => {
    process.stderr.write('READY' + String.fromCharCode(10));
    return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  }`
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), cli, '测试取消'], {
    env: { ...process.env, DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_MODEL: 'fixture', TAVILY_API_KEY: 'fixture', DEEPSEEK_BASE_URL: 'https://example.invalid/v1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => child.kill())
  let stderr = ''
  let interrupted = false
  child.stderr.on('data', (data) => {
    stderr += data.toString()
    if (!interrupted && stderr.includes('READY')) { interrupted = true; child.kill('SIGINT') }
  })
  const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
  assert.equal(code, 130)
  assert.match(stderr, /任务已取消/)
})

test('PDF 处理复用读取预算并返回原链接与页码', async () => {
  const bytes = Buffer.from('%PDF-fixture')
  const created = createWebTools({
    apiKey: 'fixture-key',
    readPage: async url => url.endsWith('/robots.txt')
      ? { url, status: 404, contentType: '', text: '' }
      : { url, status: 200, contentType: 'application/pdf', text: '', pdf: bytes },
    readPdf: async (input) => {
      assert.equal(input, bytes)
      return [{ page: 2, text: '可核对的文本' }]
    },
  })
  const result = JSON.parse(await created[1].execute({ url: pageUrl }, context()))
  assert.equal(result.url, pageUrl)
  assert.match(result.text, /PDF 第 2 页/)
  assert.deepEqual(result.pages, [2])
})

test('DSH_FAKE_IP_RANGE=1 仅放行 198.18.0.0/15,其余保留段仍拒绝', { timeout: 10_000 }, async () => {
  // 环境变量须在进程启动时设定,用子进程验证真实语义。
  const script = (allowFakeIp: boolean) => [
    'import(String.raw`./src/web/http.ts`).then(m => {',
    '  const fakeExpected = ' + (allowFakeIp ? 'true' : 'false'),
    '  const cases = [["198.18.0.251", fakeExpected], ["198.19.255.1", fakeExpected],',
    '    ["127.0.0.1", false], ["10.1.2.3", false], ["192.168.1.1", false],',
    '    ["169.254.169.254", false], ["100.64.0.1", false]]',
    '  for (const [address, expected] of cases) {',
    '    if (m.isPublicAddress(address) !== expected) { console.error("fail " + address); process.exit(1) }',
    '  }',
    '})',
  ].join('\n')
  const probe = (value: string | undefined, allowFakeIp: boolean) => promisify(execFile)('node', ['--experimental-strip-types', '-e', script(allowFakeIp)],
    { cwd: process.cwd(), env: { ...process.env, ...(value === undefined ? {} : { DSH_FAKE_IP_RANGE: value }) } })
  // 未声明:fake-ip 段照旧拒绝(默认安全)
  await probe(undefined, false)
  // 声明代理环境:仅 fake-ip 段放行,其余保留段(SSRF 后门)仍拒绝
  await probe('1', true)
})

test('DuckDuckGo 备用搜索解析标题和真实 URL', async (t) => {
  const html = [
    '<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Farticle&amp;rut=abc">标题一</a></div>',
    '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fother.com%2Fx&amp;rut=def">标题二 &amp; 副标题</a></div>',
  ].join('')
  t.mock.method(globalThis, 'fetch', async () => new Response(html))
  const results = await duckDuckGoSearch('测试', new AbortController().signal)
  assert.deepEqual(results.map(r => r.url), ['https://example.com/article', 'https://other.com/x'])
  assert.deepEqual(results.map(r => r.title), ['标题一', '标题二 & 副标题'])
})

test('候选都读失败后，换 DuckDuckGo 重搜补充备选', async () => {
  const searchFetch = async () => Response.json({ results: [
    { title: 'A1', url: 'https://news.example.com/a1', content: 'a' },
    { title: 'A2', url: 'https://news.example.com/a2', content: 'a2' },
  ] })
  const duckDuckGo = async () => [{ title: 'B', url: 'https://other.example.com/b', snippet: '' }]
  const readPage = async (url: string) => {
    const u = new URL(url)
    if (u.hostname === 'news.example.com' && u.pathname === '/robots.txt') return { url, status: 503, contentType: 'text/plain', text: '' }
    return { url, status: 200, contentType: 'text/html', text: '<title>正文</title><p>正文</p>' }
  }
  const [search, fetchTool] = createWebTools({ apiKey: 'fixture', searchFetch, duckDuckGo, readPage, dedupeUnavailable: true })

  const first = JSON.parse(await search.execute({ query: 'q' }, context()))
  assert.deepEqual(first.results.map((r: { title: string }) => r.title), ['A1', 'A2'])

  await assert.rejects(fetchTool.execute({ url: 'https://news.example.com/a1' }, context()),
    (e: Error) => (e as { code?: string }).code === 'site_rules_unavailable')

  const second = JSON.parse(await search.execute({ query: 'q2' }, context()))
  assert.ok(second.results.some((r: { url: string }) => r.url.includes('other.example.com')), '应补充 DDG 的备选 B')
})
