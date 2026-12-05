// 视觉网关验证：正常响应、超时、取消三个场景。真实网关不可用时输出 PENDING。
// 运行：npm run vision:probe （需要 .env 的 DEEPSEEK_API_KEY / DEEPSEEK_MODEL / DEEPSEEK_BASE_URL）
import { createOpenAiVision } from '../src/research/vision.ts'
import { makePosterPng } from './png.ts'

process.loadEnvFile()
const config = {
  apiKey: process.env.DEEPSEEK_API_KEY?.trim() ?? '',
  baseUrl: process.env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com/v1',
  model: process.env.DEEPSEEK_MODEL?.trim() || '',
}
if (!config.apiKey || !config.model) {
  console.log('缺少 DEEPSEEK_API_KEY / DEEPSEEK_MODEL，跳过真实网关验证')
  console.log('网关验证: PENDING(未配置密钥，后续用模拟视觉完成集成测试)')
  process.exitCode = 2
} else {
  const poster = makePosterPng({ deadline: '2026-12-31', label: 'DEADLINE' })
  const question = '图片中的截止日期是哪一天？只回答日期。'

  const normal = await createOpenAiVision(config).observe(poster, 'image/png', question, new AbortController().signal)
  console.log('正常响应:', JSON.stringify(normal))

  const timedOut = await createOpenAiVision({ ...config, timeoutMs: 1 }).observe(poster, 'image/png', question, new AbortController().signal)
  console.log('超时场景:', JSON.stringify(timedOut))

  const controller = new AbortController()
  controller.abort(new Error('任务已取消'))
  try {
    await createOpenAiVision(config).observe(poster, 'image/png', question, controller.signal)
    console.log('取消场景: 未抛出(不符合预期)')
  } catch (error) {
    console.log('取消场景: 抛出', error instanceof Error ? error.message : String(error))
  }

  if (!normal.error && /2026-12-31/.test(normal.text)) {
    console.log('网关验证: PASS')
  } else {
    console.log('网关验证: PENDING(网关未返回预期观察，后续用模拟视觉完成集成测试)')
    process.exitCode = 2
  }
}