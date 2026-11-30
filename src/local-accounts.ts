import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const accountName = /^[a-z0-9][a-z0-9_-]{2,31}$/
const accountNameHint = '账号需为 3–32 位小写字母、数字、连字符或下划线，并以字母或数字开头'
const deriveKey = (password: string, salt: string, keyLength: number): Promise<Buffer> =>
  new Promise((resolve, reject) => scrypt(password, salt, keyLength, (error, key) => error ? reject(error) : resolve(key)))
export const browserSessions = () => join(homedir(), '.dsh-web-agent', 'browser-sessions')

type Credential = { salt: string; hash: string; disabled?: boolean }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export class RegistrationError extends Error {
  readonly status: 400 | 409

  constructor(status: 400 | 409, message: string) {
    super(message)
    this.status = status
  }
}

function accountPath(directory: string, username: string): string {
  if (!accountName.test(username)) throw new Error(accountNameHint)
  return join(directory + '-accounts', username + '.json')
}

function validPassword(password: unknown): password is string {
  return typeof password === 'string' && password.length >= 12 && password.length <= 128 && password.trim().length > 0
}

function newCredential(): { password: string; credential: Credential } {
  const password = randomBytes(24).toString('base64url')
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, 32).toString('hex')
  return { password, credential: { salt, hash } }
}

function readCredential(path: string): Credential | undefined {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return
    throw error
  }
  if (!isRecord(value) || typeof value.salt !== 'string' || !/^[a-f0-9]{32}$/.test(value.salt)
    || typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.hash)
    || (value.disabled !== undefined && typeof value.disabled !== 'boolean')) {
    throw new Error('账号凭据文件格式无效')
  }
  return {
    salt: value.salt,
    hash: value.hash,
    ...(typeof value.disabled === 'boolean' ? { disabled: value.disabled } : {}),
  }
}

export function addAccount(directory: string, username: string): string {
  const path = accountPath(directory, username)
  const { password, credential } = newCredential()
  createCredential(path, credential)
  return password
}

export async function registerAccount(directory: string, username: unknown, password: unknown) {
  if (typeof username !== 'string' || !accountName.test(username)) throw new RegistrationError(400, accountNameHint)
  if (username === 'owner') throw new RegistrationError(400, '该账号名由管理员保留')
  if (!validPassword(password)) throw new RegistrationError(400, '密码须为 12–128 个字符')
  const path = accountPath(directory, username)
  const salt = randomBytes(16).toString('hex')
  const hash = (await deriveKey(password, salt, 32)).toString('hex')
  createCredential(path, { salt, hash })
  return { username, version: salt }
}

function createCredential(path: string, credential: Credential): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    writeCredential(path, credential, false)
  } catch (error) {
    if (isRecord(error) && error.code === 'EEXIST') throw new RegistrationError(409, '该账号已存在')
    throw error
  }
}

function writeCredential(path: string, credential: Credential, replace: boolean): void {
  const pending = path + '.' + randomBytes(12).toString('hex') + '.tmp'
  try {
    writeFileSync(pending, JSON.stringify(credential), { flag: 'wx', mode: 0o600 })
    if (replace) renameSync(pending, path)
    else linkSync(pending, path)
  } finally {
    rmSync(pending, { force: true })
  }
}

export function resetAccount(directory: string, username: string): string {
  const path = accountPath(directory, username)
  if (!readCredential(path)) throw new Error('账号不存在')
  const { password, credential } = newCredential()
  writeCredential(path, credential, true)
  return password
}

export function disableAccount(directory: string, username: string): void {
  const path = accountPath(directory, username)
  const existing = readCredential(path)
  if (!existing) throw new Error('账号不存在')
  writeCredential(path, { ...existing, disabled: true }, true)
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
  if (typeof username !== 'string' || !accountName.test(username) || !validPassword(password)) return
  const credential = readCredential(accountPath(directory, username))
  const actual = await deriveKey(password, credential?.salt ?? '0'.repeat(32), 32)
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
