async function responseError(response) {
  const data = await response.json()
  if (data.code === 'auth_required') window.location.replace('/login')
  const error = new Error(data.error || '本地接口请求失败')
  error.code = data.code
  error.usage = data.usage
  throw error
}

async function call(path, method = 'GET', body) {
  const response = await fetch(path, {
    method,
    ...(body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  if (!response.ok) await responseError(response)
  return response.json()
}

const sessions = '/api/sessions'
export const accountChanges = new BroadcastChannel('dsh-auth')

export async function login(username, password) {
  const account = await call('/api/auth/login', 'POST', { username, password })
  accountChanges.postMessage('login')
  return account
}

export async function register(username, password) {
  const account = await call('/api/auth/register', 'POST', { username, password })
  accountChanges.postMessage('login')
  return account
}

export async function logout() {
  await call('/api/auth/logout', 'POST')
  accountChanges.postMessage('logout')
}

export function getAccount() {
  return call('/api/auth/me')
}

export function listSessions() {
  return call(sessions)
}

export function getSession(id) {
  return call(`${sessions}/${encodeURIComponent(id)}`)
}

export function createSession() {
  return call(sessions, 'POST')
}

export function deleteSession(id) {
  return call(`${sessions}/${encodeURIComponent(id)}`, 'DELETE')
}

export function renameSession(id, title) {
  return call(`${sessions}/${encodeURIComponent(id)}/rename`, 'POST', { content: title })
}

export function sendMessage(id, question) {
  return call(`${sessions}/${encodeURIComponent(id)}/messages`, 'POST', { content: question })
}

export function stopMessage(id) {
  return call(`${sessions}/${encodeURIComponent(id)}/messages/stop`, 'POST')
}

export function crawlRequest(path = '', method = 'GET', body) {
  return call('/api/crawls' + path, method, body)
}

export async function streamMessage(id, question, onEvent) {
  const response = await fetch(`${sessions}/${encodeURIComponent(id)}/messages/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: question }),
  })
  if (!response.ok) await responseError(response)
  if (!response.body) throw new Error('本地接口没有返回进度流')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  const parse = (line) => { if (line.trim()) onEvent(JSON.parse(line)) }
  try {
    while (true) {
      const { done, value } = await reader.read()
      pending += decoder.decode(value, { stream: !done })
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) parse(line)
      if (done) break
    }
    parse(pending)
  } finally {
    reader.releaseLock()
  }
}
