export type ContentQualityStatus = 'valid' | 'uncertain' | 'rejected'
export type ContentQualityCode = 'valid' | 'uncertain' | 'garbled_text' | 'binary_content' |
  'no_static_text' | 'js_shell' | 'access_required' | 'redirect_mismatch'

export interface ContentQualityInput {
  url: string
  requestedUrl?: string
  title: string
  text: string
  html?: string
  /** 仅保留既有图片候选快照路径；调用方仍不得把它计为有效文字正文。 */
  allowImageOnly?: boolean
}

export interface ContentQualityResult {
  status: ContentQualityStatus
  code: ContentQualityCode
  reason: string
  metrics: {
    replacementCount: number
    replacementRatio: number
    controlCount: number
    effectiveChars: number
    linkCount: number
  }
}

/** 多信号、与域名和题目无关的 V1 质量门；通过只表示文字可读，不表示事实已核实。 */
export function assessContentQuality(input: ContentQualityInput): ContentQualityResult {
  const text = input.text
  const sample = text.slice(0, 200_000)
  const html = (input.html ?? '').slice(0, 500_000)
  const replacementCount = count(sample, new RegExp(String.fromCharCode(0xfffd), 'g'))
  const controlCount = countControlCharacters(sample)
  const visibleLength = Math.max(1, sample.replace(/\s/g, '').length)
  const metrics = {
    replacementCount,
    replacementRatio: replacementCount / visibleLength,
    controlCount,
    effectiveChars: count(sample, /[\p{L}\p{N}\p{S}]/gu),
    linkCount: count(html, /<a\b/gi),
  }
  const finish = (
    status: ContentQualityStatus, code: ContentQualityCode, reason: string,
  ): ContentQualityResult => ({ status, code, reason, metrics })
  if (sample.includes(String.fromCharCode(0)) || (controlCount >= 4 && controlCount / visibleLength >= 0.01)) {
    return finish('rejected', 'binary_content', '正文包含 NUL 或异常控制字符，疑似二进制内容')
  }
  if ((replacementCount >= 4 && metrics.replacementRatio >= 0.02) || (replacementCount >= 2 && metrics.replacementRatio >= 0.15)) {
    return finish('rejected', 'garbled_text', '正文包含高比例 Unicode 替换字符，疑似严重乱码')
  }

  const accessStructure = /<input\b(?=[^>]*\btype\s*=\s*["']?password\b)[^>]*>/.test(html) ||
    /<form\b(?=[^>]*(?:login|log-in|signin|sign-in|session))[^>]*>/.test(html) || /captcha/i.test(html)
  const accessText = sample.slice(0, 20_000)
  const accessPhrase = [
    /\b(?:sign in|log in)\s+to\s+(?:continue|access|view|read)\b/i,
    /\b(?:access denied|permission denied|unauthorized|subscription required)\b/i,
    /\bverify (?:that )?you (?:are|’re|'re) human\b/i,
    /请(?:先)?(?:登录|登入)[^。\n]{0,30}(?:继续|访问|查看|阅读)/,
    /(?:登录|登入)后(?:继续|访问|查看|阅读)|无权访问|访问受限|需要(?:登录|授权|订阅|权限)|验证码|人机验证/,
  ].some(pattern => pattern.test(accessText))
  const paragraphCount = text.split(/\n\s*\n/).filter(part => part.trim()).length
  const richDocumentStructure = /<(?:article|main)\b/i.test(html) &&
    (count(html, /<p\b/gi) >= 2 || /<(?:pre|table)\b/i.test(html))
  const substantiveDocument = text.trim().length > 1200 || richDocumentStructure
  const shortAccessPage = text.trim().length <= 240 && paragraphCount <= 2
  const accessRequired = !substantiveDocument &&
    ((accessPhrase && (accessStructure || shortAccessPage)) || (!text.trim() && accessStructure))
  if (accessRequired) {
    return finish('rejected', 'access_required', '页面要求登录、权限或人机验证，停止读取并换用公开来源')
  }

  if (!text.trim()) {
    if (input.allowImageOnly) return finish('valid', 'valid', '无文字正文，仅保留公开图片候选快照')
    const hasScript = /<script\b/i.test(html)
    const hasAppMount = /<[a-z][^>]*\bid\s*=\s*["']?(?:root|app|__next|__nuxt)\b/i.test(html)
    const hasExternalOrModuleScript = /<script\b(?=[^>]*(?:\bsrc\s*=|\btype\s*=\s*["']module\b))[^>]*>/i.test(html)
    if (hasScript && (hasAppMount || hasExternalOrModuleScript)) {
      return finish('rejected', 'js_shell', '页面只有脚本和应用挂载容器，没有静态正文')
    }
    return finish('rejected', 'no_static_text', '网页没有可读取的静态正文')
  }
  if (/<script\b/i.test(html) && /<[a-z][^>]*\bid\s*=\s*["']?(?:root|app|__next|__nuxt)\b/i.test(html) &&
      text.trim().length <= 240 && /^(?:loading|initializing|加载中|正在加载|请稍候)[\s.…]*$/i.test(text.trim())) {
    return finish('rejected', 'js_shell', '页面只有动态加载占位文字，没有静态正文')
  }
  if (!metrics.effectiveChars) return finish('uncertain', 'uncertain', '正文只有标点或空白，无法确认包含有效信息')

  const mismatch = obviousRedirectMismatch(input, html, metrics.linkCount)
  if (mismatch) return finish('rejected', 'redirect_mismatch', mismatch)
  return finish('valid', 'valid', '正文通过通用可读性检查，相关性与事实仍须另行核实')
}

function count(value: string, pattern: RegExp): number {
  return value.match(pattern)?.length ?? 0
}

function countControlCharacters(value: string): number {
  let total = 0
  for (const character of value) {
    const code = character.codePointAt(0)!
    if (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || (code >= 127 && code <= 159)) total++
  }
  return total
}

function obviousRedirectMismatch(input: ContentQualityInput, html: string, linkCount: number): string | undefined {
  if (!input.requestedUrl) return undefined
  let requested: URL
  let final: URL
  try {
    requested = new URL(input.requestedUrl)
    final = new URL(input.url)
  } catch { return undefined }
  if (requested.href === final.href || final.pathname !== '/' || final.search || requested.pathname === '/') return undefined
  const site = (url: URL) => url.hostname.split('.').slice(-2).join('.')
  if (site(requested) === site(final)) return undefined
  const content = `${input.title}\n${input.text.slice(0, 5000)}`
  if (/\b(?:domain (?:is )?for sale|buy this domain|parked domain)\b|域名(?:出售|停放)/i.test(content)) {
    return '深层链接跨站落到域名停放或出售页，未获得原目标正文'
  }
  if (linkCount >= 6 && input.text.trim().length <= 600 && !/<(?:article|main|table)\b/i.test(html)) {
    return '深层链接跨站落到以导航为主的通用首页，未获得原目标正文'
  }
  return undefined
}
