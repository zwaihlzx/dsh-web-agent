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
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pdf-'))
  try {
    const file = join(dir, 'document.pdf')
    await writeFile(file, bytes, { signal })
    // shortcut: read the first 8 pages, add page selection when longer documents are needed
    const { stdout } = await run(process.env.DSH_PDFTOTEXT || 'pdftotext',
      ['-enc', 'UTF-8', '-f', '1', '-l', '8', file, '-'], { signal, maxBuffer: 256_000 })
    return stdout.split('\f').map((text, index) => ({ page: index + 1, text: text.trim() }))
      .filter(page => page.text)
  } catch (error) {
    signal.throwIfAborted()
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('读取 PDF 需要安装 pdftotext（Poppler）')
    throw new Error('PDF 文本提取失败')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
