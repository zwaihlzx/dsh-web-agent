import { normalizeLink } from './discover.ts'
import type { PageContent } from './types.ts'

/** 提取正文前的公共清洗：去注释/脚本/导航，保留结构性标签给后续步骤。 */
function prepare(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
}

/** HTML → 纯文本（与 web_fetch 的 extractPage 同规则）。 */
function toText(value: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return value.replace(/<[^>]*>/g, ' ').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, name: string) => {
    if (!name.startsWith('#')) return named[name.toLowerCase()] ?? entity
    const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' '
  }).replace(/[ \t\r]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function pageTitle(html: string): string {
  const meta = /<meta\b[^>]*?property\s*=\s*["']og:title["'][^>]*?content\s*=\s*["']([^"']*)["']/i.exec(html)?.[1]
    ?? /<meta\b[^>]*?content\s*=\s*["']([^"']*)["'][^>]*?property\s*=\s*["']og:title["']/i.exec(html)?.[1]
  const title = toText(meta ?? /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')
  return (title || toText(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1] ?? '')).slice(0, 200)
}

const dateProps = ['article:published_time', 'govuk:first-published-at', 'article:modified_time', 'og:updated_time']
const datePatterns = [
  ...dateProps.flatMap(prop => [
    new RegExp(`<meta\\b[^>]*?(?:property|name)\\s*=\\s*["']${prop}["'][^>]*?content\\s*=\\s*["']([^"']+)["']`, 'i'),
    new RegExp(`<meta\\b[^>]*?content\\s*=\\s*["']([^"']+)["'][^>]*?(?:property|name)\\s*=\\s*["']${prop}["']`, 'i'),
  ]),
  /<time\b[^>]*?datetime\s*=\s*["']([^"']+)["']/i,
]

/** 日期识别：meta 时间 → time 标签。 */
function findDate(html: string): string | undefined {
  for (const pattern of datePatterns) {
    const value = pattern.exec(html)?.[1]?.trim()
    if (value && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString()
  }
  return undefined
}

/** 提取表格：保留行列结构，上限防止超大表格撑爆记录。 */
function extractTables(body: string): string[][] {
  const tables: string[][] = []
  for (const tableMatch of body.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table\s*>/gi)) {
    // 只认数据表格:<th> 是表头的语义声明。布局表格(HN 整页 <table> 排版)只有 <td>。
    if (!/<th\b/i.test(tableMatch[1])) continue
    const rows: string[][] = []
    for (const rowMatch of tableMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)) {
      const cells = [...rowMatch[1].matchAll(/<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)\s*>/gi)]
      if (cells.length) rows.push(cells.map(cell => toText(cell[1]).slice(0, 300)))
    }
    if (rows.length) tables.push(...rows)
    if (tables.length >= 200) break
  }
  return tables
}

/** 附件：非 HTML 的链接（pdf/docx/xlsx/zip 等）。 */
function extractAttachments(html: string, pageUrl: string): string[] {
  const base = new URL(pageUrl)
  const seen = new Set<string>()
  for (const match of html.matchAll(/<a\b[^>]*?href\s*=\s*["']([^"']+)["']/gi)) {
    const raw = match[1].trim()
    if (raw.startsWith('#') || /^(mailto:|javascript:|tel:)/i.test(raw)) continue
    const normalized = normalizeLink(raw, base)
    if (!normalized) continue
    if (!/\.(pdf|docx?|xlsx?|pptx?|csv|zip|rar|7z|txt|epub)(?:$|\?)/i.test(new URL(normalized).pathname)) continue
    seen.add(normalized)
  }
  return [...seen].slice(0, 50)
}

/** 面包屑 → 栏目推断；无面包屑时用路径首段。 */
function findSection(html: string, pageUrl: string): string {
  for (const pattern of [
    /<nav\b[^>]*?(?:aria-label|class)\s*=\s*["'][^"']*breadcrumb[^"']*["'][^>]*>([\s\S]*?)<\/nav\s*>/i,
    /<ol\b[^>]*?class\s*=\s*["'][^"']*breadcrumb[^"']*["'][^>]*>([\s\S]*?)<\/ol\s*>/i,
  ]) {
    const crumbs = pattern.exec(html)?.[1]
    if (!crumbs) continue
    const items = [...crumbs.matchAll(/<(?:a|span)\b[^>]*>([\s\S]*?)<\/(?:a|span)\s*>/gi)]
      .map(item => toText(item[1]).trim())
      .filter(Boolean)
    if (items.length >= 2) return items.slice(0, -1).join(' / ').slice(0, 120)
  }
  const path = new URL(pageUrl).pathname
  const segments = path.split('/').filter(Boolean)
  return segments.length ? '/' + segments[0] : '/'
}

/**
 * 从静态 HTML 提取结构化内容。
 * text 为正文纯文本；列表页/详情页的区分交给 runner（按内容长度与密度）。
 */
export function extractPageContent(html: string, pageUrl: string): PageContent {
  const cleaned = prepare(html)
  const title = pageTitle(cleaned)
  const main = isolateMain(cleaned)
  const publishedAt = findDate(cleaned)
  const text = toText(main
    .replace(/<(?:br|\/p|\/div|\/h[1-6]|\/li|\/section|\/article)\b[^>]*>/gi, '\n'))
    .slice(0, 20_000)
  return {
    title,
    text,
    sourceUrl: pageUrl,
    section: findSection(cleaned, pageUrl),
    ...(publishedAt ? { publishedAt } : {}),
    tables: extractTables(main),
    attachments: extractAttachments(cleaned, pageUrl),
  }
}

/** 优先取 <article>/<main> 容器；没有时取 body。 */
function isolateMain(html: string): string {
  const article = /<article\b[^>]*>([\s\S]*?)<\/article\s*>/i.exec(html)?.[1]
  if (article && article.length > 500) return article
  const main = /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(html)?.[1]
  if (main && main.length > 500) return main
  return /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(html)?.[1] ?? html
}

/**
 * 判断页面疑似为详情页（有正文）还是列表页/导航页。
 * runner 用它决定：列表页 → 继续发现；详情页 → 落库。
 * 中文页面按字数计：300 字以上的正文已明显不是链接列表。
 * 链接密度与查询参数是聚合页信号：正文里链接行占多数、或 URL 带 id/site/p 等参数
 * （HN 的 /from?site=、/user?id= 是评论流，字数达标也不是内容详情）。
 */
export function looksLikeDetail(content: PageContent, identityUrl = content.sourceUrl ?? ''): boolean {
  const text = content.text
  const words = text.replace(/\s+/g, '').length
  const lines = text.split('\n').filter(line => line.trim())
  if (words < 300) {
    if (lines.length <= 3 && !content.tables.length) return false
    return words >= 150 && content.tables.length + content.attachments.length > 0
  }
  const linked = lines.filter(line => /https?:\/\/|www\.|\[.*\]\(/.test(line) || /\d+\s*(points|comments|点|评论)/i.test(line)).length
  if (linked / lines.length >= 0.6) return false
  // 查询参数值为标识符而非数字的是用户/来源聚合页(/user?id=name、/from?site=host);
  // item?id=123 这类数字 id 才是内容详情。
  const match = /[?&](id|user|site|author|from)=([^&]+)/i.exec(identityUrl)
  if (match && !/^\d+$/.test(match[2])) return false
  return true
}
