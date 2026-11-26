import { randomBytes } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { mkdirSync, readdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Agent, type Llm } from './core/index.ts'
import { appendSessionEvent, createSessionRecord, deleteSessionRecord, loadSessionRecord, lockSessionRecord } from './core/session/store.ts'
import { loadCliConfig, TerminalSession } from './cli.ts'
import { accountVersion, authenticateAccount, browserSessions } from './local-accounts.ts'
import { sessionSummary, sessionView, turnReadCount } from './local-session-view.ts'
import { resolveCitation } from './ui/answer.js'
import { webPlugin, type WebPluginOptions } from './web/plugin.ts'
import { webLimits } from './web/tools.ts'

const host = '127.0.0.1'
const port = 8787
const uiDirectory = fileURLToPath(new URL('./ui/', import.meta.url))
const assetTypes = { html: 'text/html', css: 'text/css', js: 'text/javascript' } as const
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

async function jsonBody(request: IncomingMessage): Promise<{ content?: unknown; username?: unknown; password?: unknown } | null> {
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
  try { return JSON.parse(Buffer.concat(chunks).toString()) } catch { throw new HttpError(400, '请求不是有效 JSON') }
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
function citationMarkdown(text: string, citations: readonly unknown[]): string {
  return text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (whole, label: string, url: string) => {
    const citation = resolveCitation(url, label, citations)
    if (!citation.href) return `${citation.label}（${citation.note ?? '未核实'}）`
    return `[${citation.label}](${citation.href})`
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

export function createLocalServer(config: { llm: Llm; webOptions: WebPluginOptions; publicOrigin?: string }, ownerDirectory: string) {
  const publicOrigin = config.publicOrigin ? new URL(config.publicOrigin) : undefined
  if (publicOrigin && (publicOrigin.protocol !== 'https:' || publicOrigin.href !== publicOrigin.origin + '/')) {
    throw new Error('DSH_PUBLIC_ORIGIN 必须是 HTTPS 站点地址，且只能包含域名和可选端口')
  }
  // shortcut: login tokens are held in one process. Use shared storage when running multiple instances.
  const logins = new Map<string, { username: string; version: string; expiresAt: number }>()
  let pendingLogins = 0
  const cookie = (token: string, age: number) =>
    `${loginCookie}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${publicOrigin ? '; Secure' : ''}`
  let running: { directory: string; id: string; token: string; controller: AbortController; stopRequested: boolean } | undefined
  const revoke = (token: string) => {
    logins.delete(token)
    if (running?.token === token) {
      running.stopRequested = true
      running.controller.abort(new Error('账号已退出'))
    }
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

  const runTurn = async (
    response: ServerResponse,
    directory: string,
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
      const sendEvent = (event: Record<string, unknown>) => {
        if (stream && !response.destroyed && !response.writableEnded && (event.type === 'error' || currentLogin(token))) {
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
      const agent = new Agent({ llm, session, plugins: [plugin] })
      const controller = new AbortController()
      const active = { directory, id, token, controller, stopRequested: false }
      const deadline = AbortSignal.timeout(120_000)
      const disconnect = () => controller.abort(new Error('浏览器已断开'))
      response.once('close', disconnect)
      running = active
      const checkLogin = setInterval(() => currentLogin(token), 1000).unref()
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

  return createServer({ requestTimeout: 15_000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    try {
      const authority = publicOrigin?.host ?? `${host}:${request.socket.localPort}`
      const origin = publicOrigin?.origin ?? `http://${authority}`
      const method = request.method
      const path = request.url ?? ''
      const page = path === '/' || path === '/index.html' || path === '/login'
      if (request.headers.host !== authority
        || (request.headers.origin !== undefined && request.headers.origin !== origin)
        || ((method === 'POST' || method === 'DELETE') && request.headers.origin !== origin)
        || (request.headers['sec-fetch-site'] === 'cross-site' && !(publicOrigin && method === 'GET' && page))) {
        throw new HttpError(403, '仅允许研究助手页面同源访问')
      }

      const token = /(?:^|;\s*)dsh_research_login=([A-Za-z0-9_-]{43})(?:;|$)/.exec(request.headers.cookie ?? '')?.[1] ?? ''
      const username = currentLogin(token)?.username

      if (method === 'POST' && path === '/api/auth/login') {
        const body = await jsonBody(request)
        if (pendingLogins >= 4) throw new HttpError(429, '登录请求较多，请稍后再试')
        let signedIn
        pendingLogins++
        try {
          signedIn = await authenticateAccount(ownerDirectory, body?.username, body?.password)
        } finally {
          pendingLogins--
        }
        if (!signedIn) throw new HttpError(401, '账号或密码不正确')
        if (response.destroyed) return
        const now = Date.now()
        for (const [key, entry] of logins) {
          if (entry.expiresAt <= now) logins.delete(key)
        }
        revoke(token)
        const next = randomBytes(32).toString('base64url')
        logins.set(next, { ...signedIn, expiresAt: now + loginAge * 1000 })
        response.setHeader('Set-Cookie', cookie(next, loginAge))
        json(response, 200, { username: signedIn.username })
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
        const destination = username ? '/' : '/login'
        if (path !== destination) {
          response.writeHead(303, { Location: destination }).end()
          return
        }
      }
      const directory = username === 'owner' ? ownerDirectory : join(ownerDirectory + '-users', username ?? '')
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
            try { summaries.push(await sessionSummary(readRecord(directory, entry.name, false))) } catch { /* Skip unreadable records. */ }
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
          readRecord(directory, id, false)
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
          await runTurn(response, directory, id, token, question, action === '/messages/stream')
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
        const file = path === '/' ? 'index.html' : path === '/login' ? 'login.html' : /^\/([A-Za-z0-9_-]+\.(?:css|js))$/.exec(path)?.[1]
        if (file) {
          try {
            const root = await realpath(uiDirectory)
            const asset = await realpath(join(root, file))
            if (dirname(asset) !== root) throw new Error('界面文件不在指定目录')
            const bytes = await readFile(asset)
            const extension = file.split('.').at(-1) as keyof typeof assetTypes
            response.writeHead(200, { 'Content-Type': `${assetTypes[extension]}; charset=utf-8` })
            response.end(bytes)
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
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const server = createLocalServer({ ...loadCliConfig(), publicOrigin: process.env.DSH_PUBLIC_ORIGIN }, browserSessions())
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
