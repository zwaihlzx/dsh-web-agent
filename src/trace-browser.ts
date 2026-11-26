import { emitKeypressEvents, type Key } from 'node:readline'
import type { ReadStream, WriteStream } from 'node:tty'
import { terminalText } from './cli.ts'

function wrap(text: string, width: number): string[] {
  return terminalText(text).split('\n').flatMap((line) => {
    const lines: string[] = []
    let part = ''
    let used = 0
    for (const char of line.replaceAll('\t', '  ')) {
      const size = /^[\x20-\x7e]$/.test(char) ? 1 : 2
      if (part && used + size > width) {
        lines.push(part)
        part = ''
        used = 0
      }
      part += char
      used += size
    }
    return [...lines, part]
  })
}

export async function browseToolTrace(
  input: ReadStream,
  output: WriteStream,
  entries: readonly string[],
  detail: (number: number) => string,
  signal?: AbortSignal,
): Promise<void> {
  if (!entries.length || input.destroyed || input.readableEnded || output.destroyed || signal?.aborted) return
  const wasRaw = input.isRaw
  const wasFlowing = input.readableFlowing === true
  let selected = 0
  let expanded: string | undefined
  let page = 0
  let height = 1
  let pageCount = 1

  const draw = () => {
    height = Math.max(1, (output.rows || 24) - 4)
    const width = Math.max(2, (output.columns || 80) - 1)
    const lines = expanded === undefined ? entries : wrap(expanded, width)
    pageCount = Math.ceil(lines.length / height)
    page = expanded === undefined ? Math.floor(selected / height) : Math.min(page, pageCount - 1)
    const start = page * height
    const visible = lines.slice(start, start + height).map((line, index) => {
      if (expanded !== undefined) return line
      return wrap(`${start + index === selected ? '> ' : '  '}${line}`, width)[0]
    })
    const header = `工具 trace · ${page + 1}/${pageCount}`
    const footer = expanded === undefined ? '↑↓ 选择 / PgUp PgDn 翻页 / Enter 展开 / q 退出' : '↑↓ 或 PgUp PgDn 翻页 / Esc 返回 / q 退出'
    output.write(`\x1b[H\x1b[2J${[wrap(header, width)[0], '', ...visible, '', wrap(footer, width)[0]].join('\r\n')}`)
  }

  let finish: () => void = () => {}
  const onKey = (_text: string | undefined, key: Key) => {
    if (key.name === 'q' || (key.ctrl && (key.name === 'c' || key.name === 'd'))) return finish()
    if (key.name === 'escape') {
      if (expanded === undefined) return finish()
      expanded = undefined
    } else if (key.name === 'return' || key.name === 'enter') {
      if (expanded !== undefined) return
      expanded = detail(selected + 1)
      page = 0
    } else {
      const direction = key.name === 'up' || key.name === 'pageup' ? -1 : key.name === 'down' || key.name === 'pagedown' ? 1 : 0
      if (!direction) return
      if (expanded === undefined) {
        const step = key.name === 'pageup' || key.name === 'pagedown' ? height : 1
        selected = Math.max(0, Math.min(entries.length - 1, selected + direction * step))
      } else {
        page = Math.max(0, Math.min(pageCount - 1, page + direction))
      }
    }
    draw()
  }

  emitKeypressEvents(input)
  input.setRawMode(true)
  try {
    await new Promise<void>((resolve) => {
      finish = resolve
      input.on('keypress', onKey)
      input.once('end', finish)
      input.once('close', finish)
      output.once('close', finish)
      output.on('resize', draw)
      signal?.addEventListener('abort', finish, { once: true })
      output.write('\x1b[?1049h')
      draw()
      input.resume()
    })
  } finally {
    input.removeListener('keypress', onKey)
    input.removeListener('end', finish)
    input.removeListener('close', finish)
    output.removeListener('close', finish)
    output.removeListener('resize', draw)
    signal?.removeEventListener('abort', finish)
    if (!input.destroyed) input.setRawMode(wasRaw)
    if (!wasFlowing) input.pause()
    if (!output.destroyed) output.write('\x1b[?1049l')
  }
}
