import { randomBytes } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { existsSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Agent, type Llm } from './core/index.ts'
import { appendSessionEvent, createSessionRecord, deleteSessionRecord, loadSessionRecord, loadSessionRecordAsync, lockSessionRecord } from './core/session/store.ts'
import { loadCliConfig, TerminalSession } from './cli.ts'
import { accountVersion, authenticateAccount, browserSessions, registerAccount, RegistrationError } from './local-accounts.ts'
import { crawlReportMarkdown, crawlSummary, crawlView } from './local-crawl-view.ts'
import { formatAnswerEvidence, quotedAnswerFormat, sessionSummary, sessionView, turnReadCount } from './local-session-view.ts'
import { resolveCitation, type AnswerCitation } from './ui/answer.js'
import { crawlPlugin } from './web/crawl/plugin.ts'
import { CrawlRunner } from './web/crawl/runner.ts'
import { loadCrawlTask } from './web/crawl/store.ts'
import { publicUrl } from './web/http.ts'
import { webPlugin, type WebPluginOptions } from './web/plugin.ts'
import { webLimits } from './web/tools.ts'

const host = '127.0.0.1'
const port = 8787
const uiDirectory = fileURLToPath(new URL('./ui/', import.meta.url))
const assetTypes = { html: 'text/html', css: 'text/css', js: 'text/javascript', jpg: 'image/jpeg' } as const
const loginAge = 8 * 60 * 60
const loginCookie = 'dsh_research_login'

class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

async function jsonBody(request: IncomingMessage): Promise<Record<string, unknown> | null> {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, '请求必须使用 application/json')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 16_384) throw new HttpError(413, '请求超过 16 KiB')
    chunks.push(chunk)
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString())
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch { /* Report malformed input below. */ }
  throw new HttpError(400, '请求不是有效 JSON 对象')
}

async function questionFrom(request: IncomingMessage): Promise<string> {
  const body = await jsonBody(request)
  const question = typeof body?.content === 'string' ? body.content.trim() : ''
  if (!question || question.length > 2000) throw new HttpError(400, '问题必须是 1–2000 字符')
  return question
}

type SessionView = Awaited<ReturnType<typeof sessionView>>

// Markdown export reuses the browser citation rules: verified reads become links, anything else
// stays plain text with its verification note, so the export and the page never disagree.
const markdownCitation = new RegExp([
  '`([^`\\n]+)`',
  '(\\[)?\\[([^\\]\\n]+)\\]\\((https?://[^\\s)]+)\\)(\\])?',
].join('|'), 'g')

function citationMarkdown(text: string, citations: readonly AnswerCitation[]): string {
  return text.replace(markdownCitation, (whole, code, open, label: string, url: string, close) => {
    if (code) return whole
    const citation = resolveCitation(url, label, citations)
    if (!citation.href) return `${citation.label}（${citation.note ?? '未核实'}）`
    return `${open ?? ''}[${citation.label}](${citation.href})${close ?? ''}`
  })
}

function exportMarkdown(view: SessionView): string {
  const lines: string[] = [`# ${view.title}`, '']
  for (const message of view.messages) {
    if (message.role === 'user') lines.push('## 你', '', message.content, '')
    else if (message.failed === true) lines.push(`> ${message.content}`, '')
    else {
      const heading = `## 研究助手${message.truncated === true ? '(回答被截断)' : ''}`
      lines.push(heading, '', citationMarkdown(message.content, message.citations ?? []), '')
      if (message.evidence?.length) lines.push(formatAnswerEvidence(message.evidence), '')
    }
  }
  const read = view.sources.filter((source: { status: string }) => source.status === 'read')
  if (read.length) {
    lines.push('## 已读来源', '')
    for (const source of read) {
      const pages = Array.isArray(source.pages) && source.pages.length ? ` · 第 ${source.pages.join('、')} 页` : ''
      lines.push(`- [${source.title || source.url}](${source.url})${pages}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

export function createLocalServer(config: {
  llm: Llm
  webOptions: WebPluginOptions
  publicOrigin?: string
  allowRegistration?: boolean
}, ownerDirectory: string) {
  const publicOrigin = config.publicOrigin ? new URL(config.publicOrigin) : undefined
  if (publicOrigin && (publicOrigin.protocol !== 'https:' || publicOrigin.href !== publicOrigin.origin + '/')) {
    throw new Error('DSH_PUBLIC_ORIGIN 必须是 HTTPS 站点地址，且只能包含域名和可选端口')
  }
  const allowRegistration = config.allowRegistration ?? !publicOrigin
  // Follow the CLI's DSH_FAKE_IP_RANGE declaration: transparent-proxy (fake-ip) machines can crawl;
  // default stays strict so server deployments are unaffected.
  const fakeIpAllowed = process.env.DSH_FAKE_IP_RANGE === '1'
  // shortcut: login tokens are held in one process. Use shared storage when running multiple instances.
  const logins = new Map<string, { username: string; version: string; expiresAt: number }>()
  let pendingAuth = 0
  // Failed logins are tracked per normalized username so one account cannot be hammered.
  const authFailures = new Map<string, { count: number; resetAt: number }>()
  const authFailureLimit = 5
  const authFailureWindowMs = 15 * 60_000
  const authLookupKey = (username: unknown) => typeof username === 'string' ? username.trim().toLowerCase() : ''
  const purgeAuthFailures = (now: number) => {
    for (const [key, entry] of authFailures) {
      if (entry.resetAt <= now) authFailures.delete(key)
    }
    // Usernames are unbounded input; cap the map so probing cannot grow it forever.
    while (authFailures.size > 1_000) {
      const oldest = authFailures.keys().next().value
      if (oldest === undefined) break
      authFailures.delete(oldest)
    }
  }
  const authRetryAt = (key: string, now: number) => {
    purgeAuthFailures(now)
    const entry = authFailures.get(key)
    return entry && entry.count >= authFailureLimit ? entry.resetAt : 0
  }
  const recordAuthFailure = (key: string, now: number) => {
    const entry = authFailures.get(key)
    if (!entry || entry.resetAt <= now) authFailures.set(key, { count: 1, resetAt: now + authFailureWindowMs })
    else entry.count++
  }
  const cookie = (token: string, age: number) =>
    `${loginCookie}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${publicOrigin ? '; Secure' : ''}`
  let running: { directory: string; id: string; token: string; controller: AbortController; stopRequested: boolean } | undefined
  let runningCrawl: CrawlRunState | undefined
  // Unexpected crawl failures are kept per task so the detail/list APIs can surface them; a new run clears it.
  const crawlFailures = new Map<string, string>()
  const failureKey = (directory: string, id: string) => `${directory}\u0000${id}`
  const revoke = (token: string) => {
    logins.delete(token)
    if (running?.token === token) {
      running.stopRequested = true
      running.controller.abort(new Error('账号已退出'))
    }
    if (runningCrawl?.token === token) runningCrawl.controller.abort()
  }
  const currentLogin = (token: string) => {
    const login = logins.get(token)
    if (!login) return
    if (login.expiresAt > Date.now() && accountVersion(ownerDirectory, login.username) === login.version) return login
    revoke(token)
  }
  const readRecord = (directory: string, id: string, repair: boolean) => {
    try {
      return loadSessionRecord(directory, id, { allowEmpty: true, repair })
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('会话记录不存在')) throw new HttpError(404, '会话不存在')
      throw new HttpError(409, '无法读取会话记录，原文件未覆盖')
    }
  }
  const readRecordAsync = async (directory: string, id: string) => {
    try {
      return await loadSessionRecordAsync(directory, id, { allowEmpty: true })
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('会话记录不存在')) throw new HttpError(404, '会话不存在')
      throw new HttpError(409, '无法读取会话记录，原文件未覆盖')
    }
  }
  const readCrawl = (directory: string, id: string) => {
    try {
      return loadCrawlTask(directory, id)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('抓取任务不存在')) throw new HttpError(404, '抓取任务不存在')
      throw new HttpError(409, '无法读取抓取任务')
    }
  }
  interface CrawlRunState {
    directory: string
    id: string
    token: string
    controller: AbortController
    subscribers: Set<(event: Record<string, unknown>) => void>
    lastProgress: Record<string, unknown>
  }

  const publishCrawlEvent = (run: CrawlRunState, event: Record<string, unknown>) => {
    run.lastProgress = event
    for (const send of run.subscribers) send(event)
  }

  const runCrawl = (runner: CrawlRunner, directory: string, token: string) => {
    const controller = new AbortController()
    const active: CrawlRunState = { directory, id: runner.id, token, controller, subscribers: new Set(), lastProgress: {} }
    runningCrawl = active
    crawlFailures.delete(failureKey(directory, runner.id))
    const timer = setInterval(() => currentLogin(token), 1000).unref()
    // An interrupted task has no terminal event. Its saved pages can be inspected and the task resumed.
    void runner.run(controller.signal, progress => publishCrawlEvent(active, { type: 'progress', ...progress })).catch((error) => {
      if (controller.signal.aborted) return
      const message = '抓取任务异常结束，可稍后继续'
      crawlFailures.set(failureKey(directory, runner.id), message)
      console.error(`抓取任务 ${runner.id} 异常：`, error instanceof Error ? error.message : String(error))
      publishCrawlEvent(active, { type: 'error', code: 'crawl_failed', error: message })
    }).finally(() => {
      clearInterval(timer)
      publishCrawlEvent(active, { type: 'end', status: 'stopped' })
      // End every subscriber's stream: clients finish their fetch and fall back to polling.
      for (const send of active.subscribers) send({ type: 'end', status: 'stopped' })
      active.subscribers.clear()
      if (runningCrawl === active) runningCrawl = undefined
    })
  }

  const runTurn = async (
    response: ServerResponse,
    directory: string,
    crawlDirectory: string,
    id: string,
    token: string,
    question: string,
    stream: boolean,
  ) => {
    if (running) {
      json(response, 409, { code: 'turn_busy', error: '已有一轮正在运行，请稍后再试' })
      return
    }
    let unlock: (() => void) | undefined
    try {
      // Existence check first so cross-user access still answers 404; then take the lock before
      // any repairing or appending read, which is the part that must not interleave with the CLI.
      readRecord(directory, id, false)
      unlock = lockSessionRecord(directory, id)
    } catch (error) {
      if (error instanceof HttpError) throw error
      json(response, 409, { code: 'session_locked', error: error instanceof Error ? error.message : '会话记录已被锁定' })
      return
    }
    try {
      const record = readRecord(directory, id, true)
      if (stream) {
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' })
        response.flushHeaders()
      }
      // Text deltas arrive per token; re-reading the credential file for each one would block
      // the event loop. The 1s interval below refreshes this flag instead.
      let signedIn = true
      const sendEvent = (event: Record<string, unknown>) => {
        if (stream && !response.destroyed && !response.writableEnded && (event.type === 'error' || signedIn)) {
          response.write(JSON.stringify(event) + '\n')
        }
      }
      const attempts = { search: 0, read: 0 }
      let turnId = ''
      const session = new TerminalSession((event) => {
        appendSessionEvent(record.path, event)
        if (event.payload.type === 'turn/start') {
          turnId = event.payload.turnId
          sendEvent({ type: 'start', turnId })
        }
        if (event.payload.type === 'step/start') sendEvent({ type: 'progress', turnId: event.payload.turnId, phase: 'model' })
      }, id, record.events)
      const plugin = webPlugin({ ...config.webOptions, onAttempt(kind) {
        attempts[kind]++
        sendEvent({ type: 'progress', turnId, phase: kind, index: attempts[kind], limit: webLimits[kind] })
      } })
      const turnUsage = () => ({
        search: { used: attempts.search, limit: webLimits.search },
        read: { used: attempts.read, limit: webLimits.read, succeeded: turnReadCount(session.snapshot()) },
      })
      let modelFailed = false
      const llm: Llm = { async complete(input) {
        try {
          return await config.llm.complete({
            ...input,
            // Token-level deltas stream to the browser as text events; tools stay in JSON state only.
            onDelta: text => sendEvent({ type: 'text', turnId, text }),
          })
        } catch (error) {
          modelFailed = true
          throw error
        }
      } }
      const agent = new Agent({
        llm, session, answerFormat: quotedAnswerFormat, plugins: [plugin, crawlPlugin({ directory: crawlDirectory, structured: true })],
      })
      const controller = new AbortController()
      const active = { directory, id, token, controller, stopRequested: false }
      const deadline = AbortSignal.timeout(120_000)
      const disconnect = () => controller.abort(new Error('浏览器已断开'))
      response.once('close', disconnect)
      running = active
      const checkLogin = setInterval(() => { signedIn = Boolean(currentLogin(token)) }, 1000).unref()
      let outcome: Record<string, unknown>
      let status = 200
      try {
        await agent.run(question, AbortSignal.any([controller.signal, deadline]))
        outcome = { type: 'result', ...(await sessionView({ ...record, events: [...session.snapshot()] })), usage: turnUsage() }
      } catch {
        const usage = turnUsage()
        if (active.stopRequested) {
          outcome = { type: 'error', code: 'turn_cancelled', error: '本轮已停止', usage }
          status = 409
        } else if (deadline.aborted) {
          outcome = { type: 'error', code: 'turn_timeout', error: '本轮处理超时。可以缩小问题范围后再试。', usage }
          status = 504
        } else if (modelFailed && !controller.signal.aborted) {
          outcome = { type: 'error', code: 'model_request_failed', error: '模型没有返回回答。请检查模型配置或稍后再试。', usage }
          status = 502
        } else {
          outcome = { type: 'error', code: 'turn_failed', error: '本轮未完成。请重试；如果持续失败，请检查本地服务。', usage }
          status = 500
        }
      } finally {
        clearInterval(checkLogin)
        response.removeListener('close', disconnect)
        running = undefined
        agent.dispose()
      }
      if (response.destroyed) return
      if (outcome.type === 'result' && !currentLogin(token)) {
        outcome = { type: 'error', code: 'auth_required', error: '请重新登录' }
        status = 401
      }
      if (stream) {
        sendEvent(outcome)
        response.end()
      } else {
        const { type: _type, ...body } = outcome
        json(response, status, body)
      }
    } finally {
      unlock()
    }
  }

  const server = createServer({ requestTimeout: 15_000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    try {
      const authority = publicOrigin?.host ?? `${host}:${request.socket.localPort}`
      const origin = publicOrigin?.origin ?? `http://${authority}`
      const method = request.method
      const path = request.url ?? ''
      const page = path === '/' || path === '/index.html' || path === '/login' || path === '/crawl' || path === '/register'
      if (request.headers.host !== authority
        || (request.headers.origin !== undefined && request.headers.origin !== origin)
        || ((method === 'POST' || method === 'DELETE') && request.headers.origin !== origin)
        || (request.headers['sec-fetch-site'] === 'cross-site' && !(publicOrigin && method === 'GET' && page))) {
        throw new HttpError(403, '仅允许研究助手页面同源访问')
      }

      const token = /(?:^|;\s*)dsh_research_login=([A-Za-z0-9_-]{43})(?:;|$)/.exec(request.headers.cookie ?? '')?.[1] ?? ''
      const username = currentLogin(token)?.username

      const registering = path === '/api/auth/register'
      if (method === 'POST' && (path === '/api/auth/login' || registering)) {
        if (registering && !allowRegistration) throw new HttpError(404, '自助注册未开放')
        if (registering && username) throw new HttpError(409, '请先退出当前账号')
        const body = await jsonBody(request)
        if (pendingAuth >= 4) throw new HttpError(429, '账号请求较多，请稍后再试')
        const authKey = registering ? '' : authLookupKey(body?.username)
        if (!registering) {
          const retryAt = authRetryAt(authKey, Date.now())
          if (retryAt) {
            const minutes = Math.max(1, Math.ceil((retryAt - Date.now()) / 60_000))
            throw new HttpError(429, `尝试次数过多，请 ${minutes} 分钟后再试`)
          }
        }
        let signedIn
        pendingAuth++
        try {
          signedIn = await (registering ? registerAccount : authenticateAccount)(ownerDirectory, body?.username, body?.password)
        } catch (error) {
          if (error instanceof RegistrationError) throw new HttpError(error.status, error.message)
          throw error
        } finally {
          pendingAuth--
        }
        if (!signedIn) {
          if (!registering) recordAuthFailure(authKey, Date.now())
          throw new HttpError(401, '账号或密码不正确')
        }
        if (!registering) authFailures.delete(authKey)
        if (response.destroyed) return
        const now = Date.now()
        for (const [key, entry] of logins) {
          if (entry.expiresAt <= now) logins.delete(key)
        }
        revoke(token)
        const next = randomBytes(32).toString('base64url')
        logins.set(next, { ...signedIn, expiresAt: now + loginAge * 1000 })
        response.setHeader('Set-Cookie', cookie(next, loginAge))
        json(response, registering ? 201 : 200, { username: signedIn.username })
        return
      }
      if (method === 'POST' && path === '/api/auth/logout') {
        revoke(token)
        response.setHeader('Set-Cookie', cookie('', 0))
        json(response, 200, { signedOut: true })
        return
      }
      if (!username && path.startsWith('/api/')) {
        json(response, 401, { code: 'auth_required', error: '请先登录' })
        return
      }
      if (method === 'GET' && path === '/api/auth/me') {
        json(response, 200, { username })
        return
      }
      if (method === 'GET' && page) {
        const authPage = path === '/register' && allowRegistration ? '/register' : '/login'
        const destination = username ? (path === '/crawl' ? '/crawl' : '/') : authPage
        if (path !== destination) {
          response.writeHead(303, { Location: destination }).end()
          return
        }
      }
      const directory = username === 'owner' ? ownerDirectory : join(ownerDirectory + '-users', username ?? '')
      const crawlDirectory = join(ownerDirectory + '-crawls', username ?? '')
      if (path === '/api/crawls') {
        if (method === 'GET') {
          const entries = existsSync(crawlDirectory) ? readdirSync(crawlDirectory, { withFileTypes: true }) : []
          json(response, 200, entries.flatMap((entry) => {
            if (!entry.isDirectory()) return []
            try {
              const active = runningCrawl?.directory === crawlDirectory && runningCrawl.id === entry.name
              const summary = crawlSummary(loadCrawlTask(crawlDirectory, entry.name), active)
              const error = crawlFailures.get(failureKey(crawlDirectory, entry.name))
              return [error ? { ...summary, error } : summary]
            } catch { return [] }
          }).sort((left, right) => right.createdAt.localeCompare(left.createdAt)))
          return
        }
        if (method === 'POST') {
          const body = await jsonBody(request)
          if (!currentLogin(token)) throw new HttpError(401, '请先登录')
          if (runningCrawl) throw new HttpError(409, '已有抓取任务正在运行')
          let entry: URL
          try { entry = publicUrl(body?.entry, false) } catch { throw new HttpError(400, '请输入公开的 HTTP 或 HTTPS 网址') }
          const section = body?.section ?? ''
          const maxPages = body?.maxPages ?? 30
          if (typeof section !== 'string' || section.length > 500 || (section && !/^\/[^?#]*$/.test(section))) {
            throw new HttpError(400, '栏目范围需为以 / 开头的路径')
          }
          if (typeof maxPages !== 'number' || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100) {
            throw new HttpError(400, '页面上限须为 1–100')
          }
          if (body?.browser !== undefined && typeof body.browser !== 'boolean') throw new HttpError(400, '浏览器模式参数无效')
          const runner = CrawlRunner.start({
            directory: crawlDirectory, budget: { maxPages },
            scope: { entry: entry.href, includePrefixes: section ? [section] : [], excludePrefixes: [], browser: body?.browser !== false },
            readPage: config.webOptions.readPage, allowFakeIp: fakeIpAllowed,
          })
          runCrawl(runner, crawlDirectory, token)
          json(response, 201, { id: runner.id })
          return
        }
      }
      const crawlMatch = /^\/api\/crawls\/([A-Za-z0-9][A-Za-z0-9-]{0,127})(\/stop|\/resume|\/export|\/events|\/report)?$/.exec(path)
      if (crawlMatch) {
        const [, id, action] = crawlMatch
        const task = readCrawl(crawlDirectory, id)
        const active = runningCrawl?.directory === crawlDirectory && runningCrawl.id === id ? runningCrawl : undefined
        if (method === 'GET' && (!action || action === '/export')) {
          if (action) response.setHeader('Content-Disposition', `attachment; filename="crawl-${id}.json"`)
          const error = crawlFailures.get(failureKey(crawlDirectory, id))
          json(response, 200, { ...crawlView(task, Boolean(active)), ...(error ? { error } : {}) })
          return
        }
        if (method === 'GET' && action === '/events') {
          // ndjson progress stream: current summary first, then live events until the run ends.
          response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' })
          response.flushHeaders()
          const send = (event: Record<string, unknown>) => {
            if (response.destroyed || response.writableEnded) return
            response.write(JSON.stringify(event) + '\n')
            if (event.type === 'end') response.end()
          }
          send(crawlSummary(task, Boolean(active)))
          if (active) {
            send({ type: 'progress', ...(active.lastProgress as Record<string, unknown>) })
            active.subscribers.add(send)
            response.once('close', () => active.subscribers.delete(send))
          } else {
            response.end()
          }
          return
        }
        if (method === 'GET' && action === '/report') {
          const view = crawlView(task, Boolean(active))
          response.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="crawl-${id}.md"`,
          })
          response.end(crawlReportMarkdown(view))
          return
        }
        if (method === 'POST' && action === '/stop') {
          if (!active) throw new HttpError(409, '这个任务当前没有运行')
          active.controller.abort()
          json(response, 200, { id })
          return
        }
        if (method === 'POST' && action === '/resume') {
          if (runningCrawl) throw new HttpError(409, '已有抓取任务正在运行')
          if (task.events.at(-1)?.payload.type === 'task/end') throw new HttpError(409, '该任务已结束，不能继续')
          const runner = CrawlRunner.resume({
            directory: crawlDirectory, id, readPage: config.webOptions.readPage, allowFakeIp: fakeIpAllowed,
          })
          runCrawl(runner, crawlDirectory, token)
          json(response, 200, { id })
          return
        }
      }
      if (username && path.startsWith('/api/sessions')) mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (path === '/api/sessions') {
        if (method === 'POST') {
          json(response, 201, await sessionView(createSessionRecord(directory)))
          return
        }
        if (method === 'GET') {
          const sessions = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory())
          const summaries: (Awaited<ReturnType<typeof sessionSummary>>)[] = []
          for (const entry of sessions) {
            try {
              summaries.push(await sessionSummary(await readRecordAsync(directory, entry.name)))
            } catch { /* Skip unreadable records. */ }
          }
          json(response, 200, summaries.sort((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '')))
          return
        }
      }
      const match = /^\/api\/sessions\/([A-Za-z0-9][A-Za-z0-9-]{0,127})(\/messages(?:\/stream|\/stop)?|\/export|\/rename)?$/.exec(path)
      if (match) {
        const [, id, action] = match
        const ownTurn = running?.directory === directory && running.id === id ? running : undefined
        if (method === 'GET' && action === '/export') {
          const view = await sessionView(readRecord(directory, id, false))
          const markdown = exportMarkdown(view)
          response.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="session-${id}.md"`,
          })
          response.end(markdown)
          return
        }
        if (method === 'GET' && !action) {
          if (ownTurn) throw new HttpError(409, '该会话正在生成回答')
          json(response, 200, await sessionView(readRecord(directory, id, false)))
          return
        }
        if (method === 'POST' && action === '/rename') {
          const body = await jsonBody(request)
          const title = typeof body?.content === 'string' ? body.content.trim() : ''
          if (!title || title.length > 60) throw new HttpError(400, '标题必须是 1–60 字符')
          const record = readRecord(directory, id, false)
          // Custom titles live in a sidecar file; the strict JSONL event format stays untouched.
          // Await the write: reporting success before the title is on disk loses it on a crash.
          try {
            await writeFile(join(dirname(record.path), 'title.txt'), title + '\n', { mode: 0o600 })
          } catch {
            throw new HttpError(500, '标题保存失败，请稍后重试')
          }
          json(response, 200, { renamed: true, title })
          return
        }
        if (method === 'DELETE' && !action) {
          if (ownTurn) {
            json(response, 409, { code: 'turn_busy', error: '请等本轮结束或停止后再删除会话' })
            return
          }
          // 404 must win over lock status; only then take the same lock a running turn or the CLI holds.
          const record = readRecord(directory, id, false)
          let unlockDelete: () => void
          try {
            unlockDelete = lockSessionRecord(directory, id)
          } catch (error) {
            json(response, 409, { code: 'session_locked', error: error instanceof Error ? error.message : '会话记录已被锁定' })
            return
          }
          try {
            deleteSessionRecord(directory, id)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, '会话不存在')
            throw new HttpError(409, '无法删除这条会话记录')
          } finally {
            unlockDelete()
            // The lock file lives inside the session folder, so deleteSessionRecord cannot
            // remove the folder while the lock is held. Retry once the lock is gone.
            try { rmdirSync(dirname(record.path)) } catch {}
          }
          json(response, 200, { deleted: true })
          return
        }
        if (method === 'POST' && action === '/messages/stop') {
          if (!ownTurn) {
            readRecord(directory, id, false)
            json(response, 409, { code: 'turn_not_running', error: '当前会话没有正在运行的轮次' })
            return
          }
          ownTurn.stopRequested = true
          ownTurn.controller.abort(new Error('用户停止本轮'))
          json(response, 200, { stopping: true })
          return
        }
        if (method === 'POST' && (action === '/messages' || action === '/messages/stream')) {
          const question = await questionFrom(request)
          if (response.destroyed) return
          if (!currentLogin(token)) {
            json(response, 401, { code: 'auth_required', error: '请先登录' })
            return
          }
          if (running && !ownTurn) readRecord(directory, id, false)
          await runTurn(response, directory, crawlDirectory, id, token, question, action === '/messages/stream')
          return
        }
      }
      if (method === 'GET') {
        if (path === '/local-api.js') {
          const script = await readFile(new URL('./local-api.js', import.meta.url))
          response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
          response.end(script)
          return
        }
        const file = path === '/' ? 'index.html' : path === '/login' ? 'login.html' : path === '/register' ? 'register.html'
          : path === '/crawl' ? 'crawl.html' : path === '/auth-research.jpg' ? 'auth-research.jpg'
            : /^\/([A-Za-z0-9_-]+\.(?:css|js))$/.exec(path)?.[1]
        if (file) {
          try {
            const root = await realpath(uiDirectory)
            const asset = await realpath(join(root, file))
            if (dirname(asset) !== root) throw new Error('界面文件不在指定目录')
            const bytes = await readFile(asset)
            const extension = file.split('.').at(-1) as keyof typeof assetTypes
            response.writeHead(200, { 'Content-Type': extension === 'jpg' ? assetTypes.jpg : `${assetTypes[extension]}; charset=utf-8` })
            response.end(path === '/login' && allowRegistration
              ? bytes.toString('utf8').replace('id="register-link" hidden', 'id="register-link"')
              : bytes)
            return
          } catch {
            if (path === '/') throw new HttpError(404, '网页界面尚未接入，本地 API 已可用')
          }
        }
      }
      throw new HttpError(404, '未找到该入口')
    } catch (error) {
      if (!response.headersSent && !response.destroyed) {
        if (error instanceof HttpError) {
          if (error.status === 413 || error.status === 415) response.setHeader('Connection', 'close')
          json(response, error.status, { error: error.message })
        }
        else json(response, 500, { error: '本地服务处理失败' })
      }
    }
  })
  server.on('close', () => runningCrawl?.controller.abort())
  return server
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const server = createLocalServer({
      ...loadCliConfig(),
      publicOrigin: process.env.DSH_PUBLIC_ORIGIN,
      ...(process.env.DSH_ALLOW_REGISTRATION === '1' ? { allowRegistration: true } : {}),
    }, browserSessions())
    server.on('error', (error) => {
      console.error(`本地服务启动失败：${error.message}`)
      process.exitCode = 1
    })
    server.listen(port, host, () => console.log(`本地研究助手：http://${host}:${port}`))
  } catch (error) {
    console.error(error instanceof Error ? error.message : '本地服务启动失败')
    process.exitCode = 1
  }
}
