import { Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { ToolExecutionError } from '../core/tools/execution-error.ts'

const maxCompressionLayers = 3
const metaProbeBytes = 8192

/**
 * HTTP Content-Encoding 解码。原始字节和每层输出都受限；pipeline 在超限或取消时销毁所有中间流。
 * 只有完全缺失声明时才识别可靠的 gzip 文件头，避免把任意二进制猜测成压缩格式。
 */
export async function decompressBody(bytes: Buffer, contentEncoding: string, signal: AbortSignal, maxBytes: number): Promise<Buffer> {
  signal.throwIfAborted()
  if (bytes.length > maxBytes) throw pageTooLarge()
  const declared = contentEncoding.split(',').map(value => value.trim().toLowerCase()).filter(Boolean)
  const codings = declared.length
    ? declared
    : bytes.length >= 3 && bytes[0] === 0x1f && bytes[1] === 0x8b && bytes[2] === 8 ? ['gzip'] : []
  const compressedLayers = codings.filter(coding => coding !== 'identity')
  if (compressedLayers.length > maxCompressionLayers || compressedLayers.some(coding => !['gzip', 'x-gzip', 'br', 'deflate'].includes(coding))) {
    throw new ToolExecutionError('unsupported_encoding', '网页压缩格式不受支持或压缩层数过多')
  }
  if (!compressedLayers.length) return bytes

  const source = Readable.from([bytes])
  const stages: Transform[] = []
  for (const coding of compressedLayers.reverse()) {
    stages.push(coding === 'br' ? createBrotliDecompress() : coding === 'deflate' ? createInflate() : createGunzip())
    stages.push(outputLimit(maxBytes))
  }
  const chunks: Buffer[] = []
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk)
      callback()
    },
  })
  try {
    await pipeline([source, ...stages, sink], { signal })
    return Buffer.concat(chunks)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ToolExecutionError) throw error
    throw new ToolExecutionError('decompression_failed', '网页压缩数据损坏或无法解压')
  }
}

function outputLimit(maxBytes: number): Transform {
  let size = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length
      if (size > maxBytes) {
        callback(pageTooLarge())
        return
      }
      callback(null, chunk)
    },
  })
}

function pageTooLarge(): ToolExecutionError {
  return new ToolExecutionError('page_too_large', '网页传输或解压后超过 8 MB 限制')
}

/** BOM → HTTP charset → HTML 头部 meta → UTF-8。meta 只扫描 ASCII 兼容的有界头部。 */
export function decodeTextBody(bytes: Buffer, contentType: string): { text: string; charset: string } {
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf-8'
    : bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined
  const httpCharset = charsetFrom(contentType)
  const metaCharset = !bom && !httpCharset && /^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)
    ? charsetFromMeta(bytes.subarray(0, metaProbeBytes).toString('latin1')) : undefined
  const charset = bom ?? httpCharset ?? metaCharset ?? 'utf-8'
  try {
    const decoder = new TextDecoder(charset)
    return { text: decoder.decode(bytes), charset: decoder.encoding }
  } catch {
    throw new ToolExecutionError('unsupported_encoding', `网页字符编码不受支持：${charset.slice(0, 80)}`)
  }
}

function charsetFrom(value: string): string | undefined {
  return /(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(value)
    ?.slice(1).find((part: string | undefined) => part !== undefined)?.trim()
}

function charsetFromMeta(html: string): string | undefined {
  const match = /<meta\b[^>]*?\bcharset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'/>]+))/i.exec(html)
  return match?.[1]?.trim() || match?.[2]?.trim() || match?.[3]?.trim()
}
