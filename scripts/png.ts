// 最小 PNG 生成器 + 5x7 位图字体。零第三方依赖，供演示、固定场景与视觉网关探针复用。
import { deflateSync } from 'node:zlib'

// ---- PNG 编码 ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'latin1')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 8 + data.length)
  return out
}

export function renderPng(width: number, height: number, draw: (x: number, y: number) => [number, number, number, number]): Buffer {
  const raw = Buffer.alloc(height * (1 + width * 4))
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4)
    raw[rowStart] = 0
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = draw(x, y)
      const offset = rowStart + 1 + x * 4
      raw[offset] = r
      raw[offset + 1] = g
      raw[offset + 2] = b
      raw[offset + 3] = a
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---- 5x7 位图字体（数字 + 演示所需字母） ----

const FONT: Record<string, string[]> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  'A': ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  'D': ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  'E': ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  'I': ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  'L': ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  'N': ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  'T': ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  'Q': ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '00110', '00110'],
  ':': ['00000', '01100', '01100', '00000', '01100', '01100', '00000'],
  '%': ['11001', '11010', '00010', '00100', '01000', '01011', '10011'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
}

/** 计算文本按当前字体与缩放渲染后的宽度(像素)。 */
export function textWidth(text: string, scale: number): number {
  return text.length * 6 * scale - scale
}

/** 把文本的墨点坐标写入集合(未知字符按空格),返回文本宽度。 */
export function stampText(ink: Set<string>, ox: number, oy: number, text: string, scale: number): number {
  let cursor = 0
  for (const character of text.toUpperCase()) {
    const glyph = FONT[character] ?? FONT[' ']
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (glyph[row][col] !== '1') continue
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) ink.add(`${ox + cursor * 6 * scale + col * scale + dx},${oy + row * scale + dy}`)
        }
      }
    }
    cursor++
  }
  return cursor * 6 * scale - scale
}

export type PosterOptions = { deadline?: string; label?: string }

/** 海报：顶部色带标题（白字）+ 中部大号日期。日期只出现在图片中。 */
export function makePosterPng(options: PosterOptions): Buffer {
  const deadline = options.deadline ?? '2026-12-31'
  const label = options.label ?? 'DEADLINE'
  const scale = 6
  const width = Math.max(560, Math.max(textWidth(label, 4), textWidth(deadline, scale)) + 120)
  const height = 400
  const bandInk = new Set<string>()
  stampText(bandInk, Math.floor((width - textWidth(label, 4)) / 2), 18, label, 4)
  const dateInk = new Set<string>()
  stampText(dateInk, Math.floor((width - textWidth(deadline, scale)) / 2), 150, deadline, scale)
  return renderPng(width, height, (x, y) => {
    if (y < 90) return bandInk.has(`${x},${y}`) ? [255, 255, 255, 255] : y < 72 ? [30, 90, 180, 255] : [45, 105, 195, 255]
    return dateInk.has(`${x},${y}`) ? [20, 20, 20, 255] : [255, 255, 255, 255]
  })
}

/** 柱状图：若干根柱子 + 数值文本（答案如数值、单位在图内可复核）。 */
export function makeBarChartPng(values: { label: string; value: string }[]): Buffer {
  const width = 640
  const height = 420
  const count = values.length
  const slot = Math.floor((width - 80) / count)
  const ink = new Set<string>()
  const bars: { left: number; top: number }[] = []
  values.forEach((item, index) => {
    const numeric = Number(item.value)
    const barHeight = Math.min(230, Math.max(12, Math.round((numeric / 100) * 230)))
    const left = 40 + index * slot
    const barTop = 300 - barHeight
    bars.push({ left, top: barTop })
    stampText(ink, left + Math.floor((slot - textWidth(item.label, 4)) / 2), 320, item.label, 4)
    stampText(ink, left + Math.floor((slot - textWidth(item.value, 4)) / 2), barTop - 50, item.value, 4)
  })
  return renderPng(width, height, (x, y) => {
    if (ink.has(`${x},${y}`)) return [20, 20, 20, 255]
    for (const bar of bars) {
      if (x >= bar.left && x < bar.left + Math.floor(slot * 0.6) && y >= bar.top && y < 300) return [45, 105, 195, 255]
    }
    return [255, 255, 255, 255]
  })
}

/** 不可辨认的噪声图（模拟模糊/损坏海报）。 */
export function makeBlurPng(seed = 1): Buffer {
  let state = seed >>> 0 || 1
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state % 256
  }
  return renderPng(400, 300, (x, y) => {
    const noise = next()
    const band = ((x + y * 3) % 40 < 20 ? 30 : 60)
    return [band, band, band + noise % 40, 255]
  })
}