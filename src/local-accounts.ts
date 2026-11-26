import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const accountName = /^[a-z0-9][a-z0-9_-]{2,31}$/
const deriveKey = promisify(scrypt)
export const browserSessions = () => join(homedir(), '.dsh-web-agent', 'browser-sessions')

type Credential = { salt: string; hash: string; disabled?: boolean }

function accountPath(directory: string, username: string): string {
  if (!accountName.test(username)) throw new Error('账号需为 3–32 位小写字母、数字、连字符或下划线，并以字母或数字开头')
  return join(directory + '-accounts', username + '.json')
}

function newCredential(): { password: string; credential: Credential } {
  const password = randomBytes(24).toString('base64url')
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, 32).toString('hex')
  return { password, credential: { salt, hash } }
}

function readCredential(path: string): Credential | undefined {
  let value
  try {
    value = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (typeof value?.salt !== 'string' || !/^[a-f0-9]{32}$/.test(value.salt)
    || typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.hash)
    || (value.disabled !== undefined && typeof value.disabled !== 'boolean')) {
    throw new Error('账号凭据文件格式无效')
  }
  return value
}

export function addAccount(directory: string, username: string): string {
  const path = accountPath(directory, username)
  const { password, credential } = newCredential()
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(path, JSON.stringify(credential), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('该账号已存在')
    throw error
  }
  return password
}

function replaceCredential(path: string, credential: Credential): void {
  const pending = path + '.' + randomBytes(12).toString('hex') + '.tmp'
  try {
    writeFileSync(pending, JSON.stringify(credential), { flag: 'wx', mode: 0o600 })
    renameSync(pending, path)
  } finally {
    rmSync(pending, { force: true })
  }
}

export function resetAccount(directory: string, username: string): string {
  const path = accountPath(directory, username)
  if (!readCredential(path)) throw new Error('账号不存在')
  const { password, credential } = newCredential()
  replaceCredential(path, credential)
  return password
}

export function disableAccount(directory: string, username: string): void {
  const path = accountPath(directory, username)
  const existing = readCredential(path)
  if (!existing) throw new Error('账号不存在')
  replaceCredential(path, { ...existing, disabled: true })
}

export function accountVersion(directory: string, username: string): string | undefined {
  try {
    const credential = readCredential(accountPath(directory, username))
    if (credential && !credential.disabled) return credential.salt
  } catch { /* Deny existing logins if the account file cannot be read. */ }
}

export async function authenticateAccount(
  directory: string, username: unknown, password: unknown,
): Promise<{ username: string; version: string } | undefined> {
  if (typeof username !== 'string' || !accountName.test(username)
    || typeof password !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(password)) return
  const credential = readCredential(accountPath(directory, username))
  const actual = await deriveKey(password, credential?.salt ?? '0'.repeat(32), 32) as Buffer
  if (credential && !credential.disabled && timingSafeEqual(actual, Buffer.from(credential.hash, 'hex'))
    && accountVersion(directory, username) === credential.salt) {
    return { username, version: credential.salt }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [action, username, ...extra] = process.argv.slice(2)
    if (!['add', 'reset', 'disable'].includes(action) || !username || username === '--help' || extra.length) {
      console.log('用法：npm run user:add / user:reset / user:disable -- <账号名>')
      process.exitCode = username === '--help' ? 0 : 1
    } else if (action === 'disable') {
      disableAccount(browserSessions(), username)
      console.log(`账号 ${username} 已停用。会话历史已保留。`)
    } else {
      const password = (action === 'reset' ? resetAccount : addAccount)(browserSessions(), username)
      console.log(`账号：${username}\n${action === 'reset' ? '新密码' : '初始密码'}：${password}\n请保存密码。终端仅显示一次。`)
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
