import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface PdfPage {
  page: number
  text: string
}

export async function extractPdf(bytes: Buffer, signal: AbortSignal): Promise<PdfPage[]> {
  signal.throwIfAborted()
  try {
    return await extractWithPdfToText(bytes, signal)
  } catch (error) {
    signal.throwIfAborted()
    // pdftotext 缺失时降级到纯 JS 解析（unpdf），而不是直接报缺工具。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return await extractWithUnpdf(bytes)
    throw new Error('PDF 文本提取失败')
  }
}

async function extractWithPdfToText(bytes: Buffer, signal: AbortSignal): Promise<PdfPage[]> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pdf-'))
  try {
    const file = join(dir, 'document.pdf')
    await writeFile(file, bytes, { signal })
    // shortcut: read the first 8 pages, add page selection when longer documents are needed
    const { stdout } = await run(process.env.DSH_PDFTOTEXT || 'pdftotext',
      ['-enc', 'UTF-8', '-f', '1', '-l', '8', file, '-'], { signal, maxBuffer: 256_000 })
    return stdout.split('\f').map((text, index) => ({ page: index + 1, text: text.trim() }))
      .filter(page => page.text)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** 纯 JS 兜底：同样只读前 8 页，正文长度由下游 pagePreview 的 12,000 字符截断兜底。 */
async function extractWithUnpdf(bytes: Buffer): Promise<PdfPage[]> {
  const { extractText } = await import('unpdf').catch(() => {
    throw new Error('缺少 pdftotext（Poppler）或 unpdf，无法提取 PDF 文字')
  })
  const { text } = await extractText(new Uint8Array(bytes), { pages: [1, 2, 3, 4, 5, 6, 7, 8] })
  const pages = Array.isArray(text) ? text : [text]
  return pages.map((page, index) => ({ page: index + 1, text: page.trim() })).filter(page => page.text)
}
