// 评测统一口径：程序返回（有答案且无 turn/error）不等于有效完成。
const markupPattern = /<[｜|]+DSML[｜|]+|<tool_calls?\b|<\|tool_call\|>/i
const placeholders = new Set([
  '(模型只返回了工具调用，未给出最终回答)',
  '(模型未返回文本)',
])

export function completionStatus({ answer, error, truncated }) {
  const text = typeof answer === 'string' ? answer : ''
  const cleanedEmpty = !text.trim()
  const markupLeak = markupPattern.test(text)
  const placeholder = placeholders.has(text.trim())
  const isTruncated = truncated === true
  const reported = !error && !cleanedEmpty
  let invalidReason = null
  if (error) invalidReason = 'error'
  else if (cleanedEmpty) invalidReason = 'empty'
  else if (markupLeak) invalidReason = 'markup_leak'
  else if (placeholder) invalidReason = 'placeholder'
  else if (isTruncated) invalidReason = 'truncated'
  return {
    reported,
    valid: reported && invalidReason === null,
    invalidReason,
    cleanedEmpty,
    markupLeak,
    placeholder,
    truncated: isTruncated,
  }
}
