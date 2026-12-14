import { lookup } from 'node:dns/promises'
import { addAbortListener } from 'node:events'
import { request as httpRequest, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { ToolExecutionError } from '../core/tools/execution-error.ts'
import { decodeTextBody, decompressBody } from './decode.ts'

const blocked = new BlockList()
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(ip, bits, 'ipv4')
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blocked.addSubnet(ip, bits, 'ipv6')
}
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

/**
 * 透明代理(TUN/fake-ip 模式)会把所有域名解析到保留段(常见 198.18.0.0/15),
 * 与公网地址校验互斥。DSH_FAKE_IP_RANGE=1 显式声明本机处于该环境时,仅放行
 * 这一段;其余保留段仍然拒绝,默认行为不变(服务器部署安全不受影响)。
 * 运行时读取,进程内首次读取后缓存。
 */
let fakeIpAllowed: boolean | undefined

function allowsFakeIp(): boolean {
  if (fakeIpAllowed === undefined) fakeIpAllowed = process.env.DSH_FAKE_IP_RANGE === '1'
  return fakeIpAllowed
}

const fakeIpRange = new BlockList()
fakeIpRange.addSubnet('198.18.0.0', 15, 'ipv4')

export function isPublicAddress(address: string, allowFakeIp = allowsFakeIp()): boolean {
  const family = isIP(address)
  if (family === 4) {
    if (allowFakeIp && fakeIpRange.check(address, 'ipv4')) return true
    return !blocked.check(address, 'ipv4')
  }
  return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6')
}

export function publicUrl(value: unknown, allowFakeIp = allowsFakeIp(), allowLoopback = process.env.DSH_ALLOW_LOOPBACK === '1'): URL {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('URL 必须是长度不超过 2048 的字符串')
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('只允许不带凭据的 http/https URL')
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1' || hostname.endsWith('.localhost')
  // 仅本地演示/测试可显式放行回环地址与非标准端口；生产环境不设置 DSH_ALLOW_LOOPBACK。
  if (loopback && !allowLoopback) throw new Error('禁止抓取本机、内网或保留地址')
  if (!loopback && url.port) throw new Error('只允许不带凭据的 http/https 标准端口 URL')
  if (!loopback && (hostname === 'localhost' || isIP(hostname) && !isPublicAddress(hostname, allowFakeIp))) {
    throw new Error('禁止抓取本机、内网或保留地址')
  }
  url.hash = ''
  if (url.href.length > 2048) throw new Error('规范化后的 URL 超过 2048 字符')
  return url
}

export interface PageResponse {
  url: string
  status: number
  contentType: string
  text: string
  pdf?: Buffer
}

export interface ImageResponse {
  url: string
  status: number
  contentType: string
  bytes: Buffer
}

export type HttpReadStage = 'dns' | 'connect' | 'tls' | 'response' | 'download' | 'decompress' | 'decode' | 'complete'
export interface HttpReadEvent {
  stage: HttpReadStage
  phase: 'start' | 'end'
  durationMs?: number
}
export type HttpReadObserver = (event: HttpReadEvent) => void

function observeStage(observer: HttpReadObserver | undefined, stage: HttpReadStage): () => void {
  const started = performance.now()
  observer?.({ stage, phase: 'start' })
  let finished = false
  return () => {
    if (finished) return
    finished = true
    observer?.({ stage, phase: 'end', durationMs: Math.max(0, performance.now() - started) })
  }
}

async function resolvePublicHost(hostname: string, signal: AbortSignal, allowFakeIp: boolean, allowLoopback: boolean) {
  // 本地演示/测试放行回环时直接固定地址，不做公网 DNS 校验。
  if (allowLoopback && (hostname === '127.0.0.1' || hostname === '::1' || hostname === 'localhost' || hostname.endsWith('.localhost'))) {
    return hostname.includes(':') ? { address: '::1', family: 6 } : { address: '127.0.0.1', family: 4 }
  }
  let listener: ReturnType<typeof addAbortListener> | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason))
  })
  let addresses: { address: string; family: number }[]
  try { addresses = (await Promise.race([lookup(hostname, { all: true }), aborted])) as { address: string; family: number }[] }
  finally { listener?.[Symbol.dispose]() }
  signal.throwIfAborted()
  const usePublicDns = process.env.DSH_DOH_FALLBACK === '1' && hostname.includes('.') && !isIP(hostname) &&
    addresses.length > 0 && addresses.every(({ address, family }) => family === 4 && fakeIpRange.check(address, 'ipv4'))
  if (usePublicDns) addresses = await resolvePublicDns(hostname, signal)
  if (!addresses.length || addresses.some(({ address, family }) =>
    isIP(address) !== family || !isPublicAddress(address, !usePublicDns && allowFakeIp))) {
    throw new ToolExecutionError('address_blocked', 'DNS 解析包含非公网地址，已拒绝请求')
  }
  return addresses.find(item => item.family === 4) ?? addresses[0]
}

export async function readPublicPage(
  value: string, signal: AbortSignal, allowFakeIp = allowsFakeIp(), observer?: HttpReadObserver,
): Promise<PageResponse> {
  const totalStarted = performance.now()
  const url = publicUrl(value, allowFakeIp)
  signal.throwIfAborted()
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const dnsDone = observeStage(observer, 'dns')
  let address: { address: string; family: number }
  try {
    address = await resolvePublicHost(hostname, signal, allowFakeIp, process.env.DSH_ALLOW_LOOPBACK === '1')
  } finally { dnsDone() }
  const response = await new Promise<PageResponse & { location?: string }>((resolve, reject) => {
    // Pin the validated address so a second DNS lookup cannot redirect the connection to an internal host.
    const requestOptions = {
      signal,
      agent: false,
      autoSelectFamily: false,
      lookup: (_host, _options, callback) => callback(null, address.address, address.family),
      headers: { 'User-Agent': 'dsh-web-agent/1.0', Accept: 'text/html,text/plain,application/xhtml+xml,application/pdf', 'Accept-Encoding': 'identity' },
    } satisfies RequestOptions & { autoSelectFamily: false }
    const connectDone = observeStage(observer, 'connect')
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, requestOptions, (incoming) => {
      responseDone()
      const downloadDone = observeStage(observer, 'download')
      incoming.once('close', downloadDone)
      const status = incoming.statusCode ?? 0
      if (status >= 300 && status < 400 && incoming.headers.location) {
        incoming.destroy()
        resolve({ url: url.href, status, contentType: '', text: '', location: incoming.headers.location })
        return
      }
      const maxBytes = 8_000_000
      if (Number(incoming.headers['content-length'] ?? 0) > maxBytes) {
        incoming.destroy()
        reject(new ToolExecutionError('page_too_large', '网页超过 8 MB 限制'))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      incoming.on('error', error => reject(signal.aborted ? signal.reason : error))
      incoming.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          incoming.destroy(new ToolExecutionError('page_too_large', '网页超过 8 MB 限制'))
          return
        }
        chunks.push(chunk)
      })
      incoming.on('end', () => {
        void (async () => {
          downloadDone()
          const contentType = incoming.headers['content-type'] ?? ''
          const contentEncoding = incoming.headers['content-encoding'] ?? ''
          const bytes = Buffer.concat(chunks)
          const decompressionDone = observeStage(observer, 'decompress')
          let decoded: Buffer
          try {
            decoded = await decompressBody(bytes, contentEncoding, signal, maxBytes)
          } finally { decompressionDone() }
          if (/^application\/pdf\b/i.test(contentType)) {
            resolve({ url: url.href, status, contentType, text: '', pdf: decoded })
            return
          }
          const decodingDone = observeStage(observer, 'decode')
          try {
            resolve({ url: url.href, status, contentType, text: decodeTextBody(decoded, contentType).text })
          } finally { decodingDone() }
        })().catch(reject)
      })
    })
    request.on('socket', (socket) => {
      const connected = () => {
        connectDone()
        if (url.protocol !== 'https:') return
        const tlsDone = observeStage(observer, 'tls')
        socket.once('secureConnect', tlsDone)
      }
      if (socket.connecting) socket.once('connect', connected)
      else if (url.protocol !== 'https:') connectDone()
      // agent:false  normally creates a new socket. An already-connected HTTPS socket has no
      // remaining TCP/TLS interval to measure, so its timing stays absent rather than fake zero.
    })
    request.on('error', error => reject(signal.aborted ? signal.reason : error))
    const responseDone = observeStage(observer, 'response')
    request.end()
  })
  const complete = <T extends PageResponse>(page: T): T => {
    observer?.({ stage: 'complete', phase: 'end', durationMs: Math.max(0, performance.now() - totalStarted) })
    return page
  }
  if (!response.location) return complete(response)
  // Return the target without visiting it; web_fetch must check its robots policy first.
  let target: URL
  try { target = publicUrl(new URL(response.location, url).href, allowFakeIp) }
  catch (error) {
    throw new ToolExecutionError('redirect_blocked', `跳转目标${error instanceof Error ? error.message : '无效'}`)
  }
  return complete({ ...response, url: target.href })
}

/** 下载公开图片字节：DNS 固定 + 仅 jpeg/png/webp/gif + 大小限制 + 至多 3 跳跟随。 */
export async function readPublicImage(
  value: string, signal: AbortSignal, beforeRequest?: (target: URL) => Promise<void>,
): Promise<ImageResponse> {
  const maxBytes = 5_000_000
  let target = publicUrl(value)
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted()
    await beforeRequest?.(target)
    const hostname = target.hostname.replace(/^\[|\]$/g, '')
    const address = await resolvePublicHost(hostname, signal, allowsFakeIp(), process.env.DSH_ALLOW_LOOPBACK === '1')
    const response = await new Promise<{ status: number; contentType: string; location?: string; bytes: Buffer }>((resolve, reject) => {
      const requestOptions = {
        signal,
        agent: false,
        autoSelectFamily: false,
        lookup: (_host, _options, callback) => callback(null, address.address, address.family),
        headers: { 'User-Agent': 'dsh-web-agent/1.0', Accept: 'image/png,image/jpeg,image/webp,image/gif', 'Accept-Encoding': 'identity' },
      } satisfies RequestOptions & { autoSelectFamily: false }
      const request = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, requestOptions, (incoming) => {
        const status = incoming.statusCode ?? 0
        const contentType = (incoming.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
        if (status >= 300 && status < 400 && incoming.headers.location) {
          incoming.destroy()
          resolve({ status, contentType, location: incoming.headers.location, bytes: Buffer.alloc(0) })
          return
        }
        if (status < 200 || status >= 300) {
          incoming.destroy()
          reject(new ToolExecutionError('http_error', '图片请求失败：HTTP ' + status))
          return
        }
        if (!/^image\/(?:jpeg|png|webp|gif)\b/i.test(contentType)) {
          incoming.destroy()
          reject(new ToolExecutionError('unsupported_content_type', '图片仅支持 jpeg/png/webp/gif，实际类型：' + (contentType || '未知')))
          return
        }
        if (Number(incoming.headers['content-length'] ?? 0) > maxBytes) {
          incoming.destroy()
          reject(new ToolExecutionError('image_too_large', `图片超过 ${maxBytes / 1_000_000} MB 限制`))
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        incoming.on('error', reject)
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxBytes) {
            incoming.destroy(new ToolExecutionError('image_too_large', `图片超过 ${maxBytes / 1_000_000} MB 限制`))
            return
          }
          chunks.push(chunk)
        })
        incoming.on('end', () => resolve({ status, contentType, bytes: Buffer.concat(chunks) }))
      })
      request.on('error', reject)
      request.end()
    })
    if (!response.location) return { url: target.href, status: response.status, contentType: response.contentType, bytes: response.bytes }
    if (hop >= 3) throw new ToolExecutionError('redirect_limit', `图片跳转超过 3 次，已停止：${response.location}`)
    try {
      target = publicUrl(new URL(response.location, target).href)
    } catch (error) {
      throw new ToolExecutionError('redirect_blocked', `跳转目标${error instanceof Error ? error.message : '无效'}`)
    }
  }
}

async function resolvePublicDns(hostname: string, signal: AbortSignal) {
  // 最多一次重试：只救连接瞬断/超时，两次共用外层 signal，不重置计时。
  for (let attempt = 0; ; attempt++) {
    try {
      return await queryPublicDns(hostname, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (attempt >= 1 || !isTransientDnsError(error)) {
        throw new ToolExecutionError('public_dns_unavailable', '系统 DNS 返回代理保留地址，备用公网 DNS 未能完成查询')
      }
    }
  }
}

async function queryPublicDns(hostname: string, signal: AbortSignal): Promise<{ address: string; family: number }[]> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)])
  const results = await Promise.all(([['A', 1, 4], ['AAAA', 28, 6]] as const).map(async ([type, id, family]) => {
    const endpoint = new URL('https://1.1.1.1/dns-query')
    endpoint.searchParams.set('name', hostname)
    endpoint.searchParams.set('type', type)
    const response = await fetch(endpoint, {
      headers: { Accept: 'application/dns-json' }, redirect: 'error', signal: deadline,
    })
    const result = await readJsonResponse(response, 16_384) as { Status?: number; TC?: boolean; Answer?: unknown }
    if (result?.Status !== 0 || result.TC === true || (result.Answer !== undefined && !Array.isArray(result.Answer))) {
      throw new Error('DNS 查询未返回有效应答')
    }
    return (result.Answer ?? []).flatMap(record => record?.type === id
      ? [{ family, address: typeof record.data === 'string' ? record.data : '' }] : [])
  }))
  signal.throwIfAborted()
  return results.flat()
}

function isTransientDnsError(error: unknown): boolean {
  const e = error as { cause?: { code?: string }; code?: string }
  const code = e.cause?.code ?? e.code
  if (typeof code === 'string' && ['ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)) return true
  return error instanceof Error && error.name === 'TimeoutError'
}

export async function readJsonResponse(response: Response, maxBytes = 1_000_000): Promise<unknown> {
  return JSON.parse(await readTextResponse(response, maxBytes, '搜索'))
}

export async function readTextResponse(response: Response, maxBytes: number, label: string): Promise<string> {
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`${label}请求失败：HTTP ${response.status}`)
  }
  if (!response.body) throw new Error(`${label}返回空响应`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > maxBytes) throw new Error(`${label}响应超过大小限制`)
      chunks.push(value)
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally { await reader.cancel() }
}
