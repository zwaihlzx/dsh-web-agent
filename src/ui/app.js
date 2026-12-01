import {
  accountChanges, getAccount, logout, listSessions, getSession, createSession, deleteSession, renameSession, streamMessage, stopMessage,
} from './local-api.js'
import { renderAnswer, safeHttpUrl } from './answer.js'

const elements = {
  accountName: document.querySelector('#account-name'),
  logout: document.querySelector('#logout-button'),
  sessionList: document.querySelector('#session-list'),
  sessionLoading: document.querySelector('#session-loading'),
  newSession: document.querySelector('#new-session'),
  title: document.querySelector('#session-title'),
  messages: document.querySelector('#messages'),
  sources: document.querySelector('#sources'),
  sourceCount: document.querySelector('#source-count'),
  sourceNotice: document.querySelector('#source-notice'),
  usage: document.querySelector('#turn-usage'),
  tools: document.querySelector('#tools'),
  toolCount: document.querySelector('#tool-count'),
  composer: document.querySelector('#composer'),
  question: document.querySelector('#question'),
  send: document.querySelector('#send-button'),
  waiting: document.querySelector('#waiting'),
  waitingTitle: document.querySelector('#waiting-title'),
  waitingHint: document.querySelector('#waiting-hint'),
  stop: document.querySelector('#stop-button'),
  error: document.querySelector('#error-banner'),
  errorTitle: document.querySelector('#error-title'),
  errorText: document.querySelector('#error-text'),
  retry: document.querySelector('#retry-button'),
  export: document.querySelector('#export-button'),
}

const state = {
  sessions: [],
  currentId: null,
  current: null,
  pending: false,
  operation: null,
  failure: null,
  usage: null,
  loadVersion: 0,
  requestVersion: 0,
  turnId: null,
  progress: null,
  draft: null,
  stopPending: false,
}

const customerErrors = {
  delete: {
    title: '未能删除会话',
    message: '请等当前操作结束，或刷新会话列表后再试。',
    action: '',
  },
  rename: {
    title: '未能重命名会话',
    message: '标题没有保存。请等当前操作结束后再试。',
    action: '',
  },
  create: {
    title: '新建会话未完成',
    message: '没有创建新会话。请稍后重新尝试。',
    action: '重新新建',
  },
  send: {
    title: '发送未完成',
    message: '你输入的问题还在编辑框中。请确认网络后重试发送。',
    action: '重试发送',
  },
  model_request_failed: {
    title: '模型没有返回回答',
    message: '问题已保留。稍后可以重试；如果一直失败，请检查本地模型配置。',
    action: '重试发送',
  },
  turn_timeout: {
    title: '本轮处理超时',
    message: '问题已保留。试着缩小问题范围，或只提供一个重点链接。',
    action: '修改问题',
  },
  turn_busy: {
    title: '还有一轮正在处理',
    message: '这次没有重复发送。请等当前操作完成后再试。',
    action: '重试发送',
  },
  session_locked: {
    title: '会话被其他程序占用',
    message: '这个会话可能正在命令行聊天中使用。请先关闭那边的窗口，或换一个会话。',
    action: '重试发送',
  },
  turn_failed: {
    title: '本轮未完成',
    message: '问题已保留。可以重试；如果一直失败，请检查本地服务。',
    action: '重试发送',
  },
  turn_cancelled: {
    title: '已停止',
    message: '草稿和旧回答已保留，可以继续提问。已发出的请求可能已产生费用，不承诺退回额度。',
    action: '继续提问',
  },
  stop_failed: {
    title: '停止请求未完成',
    message: '请确认本地服务仍在运行，再尝试停止。当前草稿已保留。',
    action: '继续提问',
  },
}

const sourceStatuses = {
  read: '已读正文',
  snippet: '仅搜索摘要',
  error: '读取失败',
}

function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function formatTime(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date)
}

let sessionListKey = ''

function renderSessions() {
  sessionListKey = `${state.pending}|${state.currentId}`
  elements.sessionList.replaceChildren()
  for (const session of state.sessions) {
    const row = element('div', 'session-row')
    const button = element('button', `session-item${session.id === state.currentId ? ' active' : ''}`)
    button.type = 'button'
    button.dataset.sessionId = session.id
    button.disabled = state.pending
    button.setAttribute('aria-current', session.id === state.currentId ? 'page' : 'false')
    button.append(
      element('span', 'session-item-title', session.title),
      element('span', 'session-item-preview', session.preview),
      element('time', 'session-item-time', formatTime(session.updatedAt)),
    )
    button.addEventListener('click', () => openSession(session.id))
    const rename = element('button', 'session-delete session-rename', '重命名')
    rename.type = 'button'
    rename.disabled = state.pending
    rename.setAttribute('aria-label', `重命名会话：${session.title}`)
    rename.addEventListener('click', () => renameSessionPrompt(session))
    const remove = element('button', 'session-delete', '删除')
    remove.type = 'button'
    remove.disabled = state.pending
    remove.setAttribute('aria-label', `删除会话：${session.title}`)
    remove.addEventListener('click', () => removeSession(session))
    row.append(button, rename, remove)
    elements.sessionList.append(row)
  }
}

function renderMessages() {
  elements.messages.replaceChildren()
  if (!state.current?.messages.length) {
    const empty = element('div', 'empty-chat')
    empty.append(
      element('div', 'empty-chat-icon', '问'),
      element('h3', '', '开始一个新的研究问题'),
      element('p', '', state.current ? '可以要求核对多个来源，或让助手读取一份公开 PDF。' : '先新建或打开一个研究会话。'),
    )
    elements.messages.append(empty)
    return
  }
  for (const message of state.current.messages) {
    const article = element('article', `message ${message.role}${message.failed === true ? ' failed' : ''}`)
    article.dataset.messageId = message.id
    const meta = element('div', 'message-meta')
    meta.append(
      element('span', 'message-role', message.role === 'user' ? '你' : '研究助手'),
      element('time', '', formatTime(message.createdAt)),
    )
    if (message.failed === true) {
      const body = element('p', 'message-content message-failure', message.content)
      body.setAttribute('role', 'note')
      article.append(meta, body)
      elements.messages.append(article)
      continue
    }
    const body = message.role === 'assistant' ? element('div', 'message-content answer') : element('p', 'message-content', message.content)
    if (message.role === 'assistant') renderAnswer(body, message.content, message.citations, { truncated: message.truncated === true })
    article.append(meta, body)
    if (message.evidence?.length) {
      const evidence = element('details', 'answer-evidence')
      evidence.append(element('summary', '', `原文证据（${message.evidence.length}）`))
      for (const item of message.evidence) {
        const quote = element('blockquote', '', item.quote)
        const url = safeHttpUrl(item.url)
        if (url) {
          const source = element('a', 'answer-citation', item.label)
          source.href = url
          source.target = '_blank'
          source.rel = 'noopener noreferrer'
          quote.append(element('br'), source)
        }
        evidence.append(quote)
      }
      article.append(evidence)
    }
    elements.messages.append(article)
  }
  const lastAnswer = elements.messages.querySelector('.message.assistant:last-child')
  if (lastAnswer) elements.messages.scrollTop = lastAnswer.offsetTop - 12
}

function renderSources() {
  const sources = state.current?.sources ?? []
  const unread = sources.filter(source => source.status === 'error')
  const skipped = unread.filter(source => source.issue?.code === 'read_limit').length
  const failed = unread.length - skipped
  elements.sources.replaceChildren()
  elements.sourceCount.textContent = String(sources.length)
  elements.sourceNotice.hidden = unread.length === 0
  elements.sourceNotice.textContent = unread.length
    ? `${[failed && `${failed} 份资料读取失败`, skipped && `${skipped} 份因读取次数用完未读取`].filter(Boolean).join('，')}。具体原因见下方。`
    : ''
  if (!sources.length) {
    elements.sources.append(element('div', 'empty-evidence', '读取资料后，这里会显示原文链接与证据状态。'))
    return
  }
  for (const source of sources) {
    const card = element('article', 'source-card')
    card.dataset.sourceId = source.id
    const topline = element('div', 'source-topline')
    const pages = Array.isArray(source.pages)
      ? source.pages.filter(page => Number.isSafeInteger(page) && page > 0)
      : Number.isSafeInteger(source.page) && source.page > 0 ? [source.page] : []
    const kind = source.kind === 'pdf'
      ? `PDF${pages.length ? ` · 第 ${pages.join('、')} 页` : ''}`
      : '网页来源'
    topline.append(
      element('span', 'source-kind', kind),
      element('span', `status-badge status-${source.status}`, sourceStatuses[source.status] ?? '未知状态'),
    )
    const url = safeHttpUrl(source.url)
    const title = url && source.title === source.url ? new URL(url).hostname.replace(/^www\./, '') : source.title
    card.append(topline, element('h3', '', title))
    if (source.status === 'error') {
      card.append(element('p', 'source-error', source.issue?.message || '没有读到这份资料的正文。可以查看其他来源。'))
    } else if (source.excerpt) {
      const preview = element('details', 'source-preview')
      preview.append(element('summary', '', source.status === 'snippet' ? '搜索摘要' : '正文片段'), element('p', '', source.excerpt))
      card.append(preview)
      if (source.status === 'snippet') {
        card.append(element('p', 'source-read-note', '这里只有搜索摘要，正文尚未读取。'))
      }
    }
    if (url) {
      const link = element('a', 'source-link', '打开原文 ↗')
      link.href = pages.length ? `${url.split('#')[0]}#page=${pages[0]}` : url
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      card.append(link)
    } else {
      card.append(element('span', 'invalid-link', '原文链接不可用：仅允许有效的 HTTP/HTTPS 地址'))
    }
    elements.sources.append(card)
  }
}

function toolField(label, value, isError = false) {
  const field = element('div', `tool-field${isError ? ' error' : ''}`)
  field.append(element('strong', '', label), element('pre', '', value))
  return field
}

function renderTools() {
  const tools = state.current?.tools ?? []
  elements.tools.replaceChildren()
  elements.toolCount.textContent = String(tools.length)
  if (!tools.length) {
    elements.tools.append(element('div', 'empty-evidence', '暂无工具记录。'))
    return
  }
  for (const tool of tools) {
    const details = element('details', 'tool-record')
    details.dataset.toolId = tool.id
    const summary = element('summary')
    summary.append(
      element('span', 'tool-name', tool.name),
      element('span', `status-badge status-${tool.status}`, tool.status === 'success' ? '成功' : tool.status === 'running' ? '进行中' : '失败'),
    )
    const content = element('div', 'tool-content')
    content.append(toolField('参数', JSON.stringify(tool.arguments, null, 2)))
    if (tool.status === 'success') content.append(toolField('结果', tool.result))
    if (tool.status === 'error') content.append(toolField('错误', tool.error, true))
    details.append(summary, content)
    elements.tools.append(details)
  }
}

function renderCurrent() {
  elements.title.textContent = state.current?.title ?? '未选择会话'
  elements.export.hidden = !state.current?.messages?.length
  renderMessages()
  renderSources()
  renderTools()
}

elements.export.addEventListener('click', () => {
  if (!state.current?.id) return
  const link = element('a')
  link.href = `/api/sessions/${encodeURIComponent(state.current.id)}/export`
  link.download = `session-${state.current.id}.md`
  link.click()
})

function showFailure(kind, code) {
  const copy = (kind === 'send' || kind === 'rename') && Object.hasOwn(customerErrors, code) ? customerErrors[code] : customerErrors[kind]
  state.failure = { kind, code }
  elements.errorTitle.textContent = copy.title
  elements.errorText.textContent = copy.message
  elements.retry.textContent = copy.action
  elements.error.hidden = false
}

function clearFailure() {
  state.failure = null
  elements.error.hidden = true
  elements.errorTitle.textContent = customerErrors.send.title
  elements.errorText.textContent = ''
  elements.retry.textContent = customerErrors.send.action
}

// The streaming draft shows tokens as they arrive; it is replaced by the final message on result.
function renderDraft() {
  const existing = elements.messages.querySelector('.message-draft')
  if (!state.draft) {
    existing?.remove()
    return
  }
  let bubble = existing
  if (!bubble) {
    bubble = element('article', 'message assistant message-draft')
    const meta = element('div', 'message-meta')
    meta.append(element('span', 'message-role', '研究助手'))
    const content = element('div', 'message-content answer')
    bubble.append(meta, content)
    elements.messages.append(bubble)
  }
  const target = bubble.querySelector('.message-content')
  if (target.textContent !== state.draft) target.textContent = state.draft
  bubble.scrollIntoView({ block: 'end' })
}

function renderPending() {
  const creating = state.pending && state.operation === 'create'
  const deleting = state.pending && state.operation === 'delete'
  const renaming = state.pending && state.operation === 'rename'
  const sending = state.pending && state.operation === 'send'
  const progress = state.progress
  elements.question.disabled = state.pending
  elements.send.disabled = state.pending || !state.current
  elements.newSession.disabled = state.pending
  renderDraft()
  elements.waiting.hidden = !state.pending
  elements.waitingTitle.textContent = creating ? '正在新建会话'
    : deleting ? '正在删除会话'
    : renaming ? '正在保存标题'
    : state.stopPending ? '正在停止本轮'
    : progress?.phase === 'search' ? `正在查找资料（第 ${progress.index} 次）`
    : progress?.phase === 'read' ? `正在读取第 ${progress.index} 份资料`
    : '正在分析问题'
  elements.waitingHint.textContent = creating
    ? '请稍候，完成后会自动打开新会话。'
    : deleting || renaming ? '请稍候。'
    : state.stopPending ? '后续调用已取消，正在等待本轮收尾。'
    : '只显示实际步骤。停止后仍可继续提问；已发出的请求可能已产生费用。'
  elements.stop.hidden = !sending
  elements.stop.disabled = state.stopPending
  elements.stop.textContent = state.stopPending ? '正在停止…' : '停止本轮'
  elements.retry.disabled = state.pending
  elements.retry.hidden = !state.failure || ['delete', 'rename'].includes(state.failure.kind)
  const usage = state.usage
  elements.usage.hidden = !usage
  const succeeded = Number.isSafeInteger(usage?.read.succeeded) ? `，成功读到正文 ${usage.read.succeeded} 份` : ''
  elements.usage.textContent = usage
    ? `本轮尝试：搜索 ${usage.search.used}/${usage.search.limit} 次，读取 ${usage.read.used}/${usage.read.limit} 次${succeeded}`
    : ''
  // Token deltas call renderPending repeatedly; rebuild the list only when it would change.
  if (sessionListKey !== `${state.pending}|${state.currentId}`) renderSessions()
}

async function openSession(id) {
  if (state.pending) return
  const version = ++state.loadVersion
  state.currentId = id
  state.current = null
  state.usage = null
  clearFailure()
  renderCurrent()
  elements.title.textContent = '正在加载会话…'
  renderPending()
  try {
    const session = await getSession(id)
    if (version !== state.loadVersion) return
    state.current = session
    renderCurrent()
  } catch {
    if (version !== state.loadVersion) return
    elements.title.textContent = '会话加载失败'
    elements.messages.replaceChildren(element('div', 'empty-chat', '会话没有加载成功。请重新打开，或稍后再试。'))
  } finally {
    if (version === state.loadVersion) renderPending()
  }
}

async function renameSessionPrompt({ id, title }) {
  if (state.pending) return
  const next = window.prompt('新的会话标题（1–60 字符）：', title)
  if (next === null) return
  const trimmed = next.trim()
  if (!trimmed || trimmed.length > 60 || trimmed === title) return
  state.pending = true
  state.operation = 'rename'
  clearFailure()
  renderPending()
  try {
    await renameSession(id, trimmed)
    for (const session of state.sessions) {
      if (session.id === id) session.title = trimmed
    }
    if (state.current?.id === id && state.current) state.current.title = trimmed
    renderSessions()
    renderCurrent()
  } catch (error) {
    showFailure('rename', error?.code === 'auth_required' ? 'auth_required' : undefined)
  } finally {
    state.pending = false
    state.operation = null
    renderPending()
  }
}

async function removeSession({ id, title }) {
  if (state.pending || !window.confirm(`永久删除「${title}」？这会删除对话和工具记录，无法撤销。`)) return
  state.pending = true
  state.operation = 'delete'
  clearFailure()
  renderPending()
  const selected = state.currentId === id
  try {
    await deleteSession(id)
    state.sessions = state.sessions.filter(session => session.id !== id)
    if (selected) {
      ++state.loadVersion
      state.currentId = null
      state.current = null
      state.usage = null
      renderCurrent()
    }
  } catch {
    showFailure('delete')
  } finally {
    state.pending = false
    state.operation = null
    renderPending()
    const next = elements.sessionList.querySelector('.session-item.active') ?? elements.newSession
    next.focus()
  }
}

async function submitQuestion(question) {
  if (state.pending || !state.current || !question.trim()) return
  const sessionId = state.current.id
  const version = ++state.requestVersion
  state.pending = true
  state.operation = 'send'
  state.usage = null
  state.turnId = null
  state.progress = null
  clearFailure()
  renderPending()
  try {
    let streamed = ''
    await streamMessage(sessionId, question, (event) => {
      if (version !== state.requestVersion || state.currentId !== sessionId) return
      if (event.type === 'start') {
        state.turnId = event.turnId
      } else if (event.type === 'text' && event.turnId === state.turnId) {
        streamed += event.text
        state.draft = streamed
        renderPending()
      } else if (event.type === 'progress' && event.turnId === state.turnId) {
        state.progress = event
        renderPending()
      } else if (event.type === 'result') {
        clearFailure()
        state.current = event
        state.usage = event.usage
        state.draft = null
        elements.question.value = ''
        const { id, title, updatedAt, preview } = event
        state.sessions = [{ id, title, updatedAt, preview }, ...state.sessions.filter(session => session.id !== id)]
        renderCurrent()
        renderSessions()
      } else if (event.type === 'error') {
        state.usage = event.usage
        showFailure('send', event.code)
      }
    })
  } catch (error) {
    if (version !== state.requestVersion) return
    state.usage = error?.usage
    showFailure('send', error?.code)
  } finally {
    if (version === state.requestVersion) {
      state.pending = false
      state.operation = null
      state.turnId = null
      state.progress = null
      state.draft = null
      state.stopPending = false
      renderPending()
      elements.question.focus()
    }
  }
}

elements.stop.addEventListener('click', async () => {
  if (!state.pending || state.operation !== 'send' || state.stopPending || !state.current) return
  const sessionId = state.current.id
  const version = state.requestVersion
  state.stopPending = true
  renderPending()
  try {
    await stopMessage(sessionId)
  } catch (error) {
    if (version !== state.requestVersion || error?.code === 'turn_not_running') return
    state.stopPending = false
    showFailure('send', 'stop_failed')
    renderPending()
  }
})

elements.composer.addEventListener('submit', event => {
  event.preventDefault()
  submitQuestion(elements.question.value)
})

elements.question.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault()
    elements.composer.requestSubmit()
  }
})

elements.retry.addEventListener('click', () => {
  if (state.pending || !state.failure) return
  if (['turn_timeout', 'turn_cancelled', 'stop_failed'].includes(state.failure.code)) elements.question.focus()
  else if (state.failure.kind === 'send') elements.composer.requestSubmit()
  else if (state.failure.kind === 'create') createNewSession()
})

async function createNewSession() {
  if (state.pending) return
  ++state.loadVersion
  state.pending = true
  state.operation = 'create'
  clearFailure()
  renderPending()
  try {
    const session = await createSession()
    const { id, title, updatedAt, preview } = session
    state.sessions = [{ id, title, updatedAt, preview }, ...state.sessions]
    state.currentId = id
    state.current = session
    state.usage = null
    renderCurrent()
  } catch {
    showFailure('create')
  } finally {
    state.pending = false
    state.operation = null
    renderPending()
    elements.question.focus()
  }
}

elements.newSession.addEventListener('click', () => {
  createNewSession()
})

elements.logout.addEventListener('click', async () => {
  elements.logout.disabled = true
  try {
    await logout()
    window.location.replace('/login')
  } catch {
    elements.logout.disabled = false
    window.alert('退出登录失败，请重试。')
  }
})

window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload()
})
accountChanges.addEventListener('message', () => window.location.reload())

async function initialize() {
  try {
    const [account, sessions] = await Promise.all([getAccount(), listSessions()])
    elements.accountName.textContent = account.username
    state.sessions = sessions
    elements.sessionLoading.hidden = true
    if (state.sessions[0]) await openSession(state.sessions[0].id)
    else {
      renderCurrent()
      renderPending()
    }
  } catch {
    elements.sessionLoading.textContent = '会话列表暂时没有加载成功，请稍后刷新页面重试。'
    elements.title.textContent = '会话列表加载失败'
    renderPending()
  }
}

initialize()
