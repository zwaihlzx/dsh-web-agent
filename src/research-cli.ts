import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { loadCliConfig, terminalText } from './cli.ts'
import { diffRuns } from './research/diff.ts'
import { createLedger } from './research/ledger.ts'
import { writeRunReport } from './research/report.ts'
import { runResearch, validateResearchTask } from './research/runner.ts'
import { verifyClaimsAsync } from './research/verify.ts'
import { createOpenAiVision, compileMockVision } from './research/vision.ts'

const usage = [
  'npm run research -- run --task-file <任务 JSON> --root <账本目录> [--visual]',
  'npm run research -- verify --task <id> --run <id> --root <账本目录>',
  'npm run research -- compare --task <id> --run-a <id> --run-b <id> --root <账本目录>',
  '视觉相关环境变量：DSH_VISION_MOCK=1 + DSH_VISION_MOCK_FILE=<mock 观察表 JSON> 使用模拟视觉；DSH_IMAGE_CDN_HOSTS=域名1,域名2 允许跨域图片 CDN。',
].join('\n')

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv
  if (command === '--help' || command === '-h' || args.includes('--help')) {
    console.log(usage)
    return
  }

  const flags = command === 'run' ? ['task-file', 'root', 'visual']
    : command === 'verify' ? ['task', 'run', 'root']
      : command === 'compare' ? ['task', 'run-a', 'run-b', 'root'] : undefined
  if (!flags) throw new Error(usage)
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(flags.map(flag => [flag, flag === 'visual' ? { type: 'boolean' } : { type: 'string' }])),
  })
  for (const flag of flags.filter(flag => flag !== 'visual')) {
    const value = values[flag]
    if (typeof value !== 'string' || !value.trim()) throw new Error('缺少参数 --' + flag)
  }
  const root = resolve(values.root as string)

  if (command === 'run') {
    const task = validateResearchTask(JSON.parse(await readFile(values['task-file'] as string, 'utf8')))
    try {
      process.loadEnvFile()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const { llm, webOptions } = loadCliConfig()
    let vision: ReturnType<typeof createOpenAiVision> | undefined
    if (values.visual) {
      const mockFile = process.env.DSH_VISION_MOCK_FILE?.trim()
      if (process.env.DSH_VISION_MOCK === '1' && mockFile) {
        const table = JSON.parse(await readFile(mockFile, 'utf8')) as { images?: { url?: string; sha256?: string; observation: string }[] }
        vision = compileMockVision(table.images ?? [])
      } else {
        vision = createOpenAiVision({
          apiKey: process.env.DEEPSEEK_API_KEY!.trim(),
          baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
          model: process.env.DEEPSEEK_MODEL!.trim(),
        })
      }
    }
    const imageHosts = (process.env.DSH_IMAGE_CDN_HOSTS ?? '').split(',').map(host => host.trim()).filter(Boolean)
    const controller = new AbortController()
    const interrupt = () => controller.abort(new Error('任务已取消'))
    process.once('SIGINT', interrupt)
    try {
      const run = await runResearch(task, {
        llm, apiKey: webOptions.apiKey, renderer: webOptions.renderer, root, model: process.env.DEEPSEEK_MODEL?.trim(),
        signal: controller.signal,
        vision,
        allowImageHosts: imageHosts,
      })
      console.log('运行 ' + run.id)
      console.log('简报 ' + resolve(root, task.id, 'runs', run.id, 'report.md'))
    } finally {
      process.removeListener('SIGINT', interrupt)
    }
    return
  }

  const task = values.task as string
  const ledger = createLedger(root)
  if (command === 'verify') {
    const run = await ledger.loadRun(task, values.run as string)
    if (run.status !== 'done') throw new Error('只能重新核验已完成的运行：' + run.id)
    await writeRunReport(ledger, run)
    const images = await ledger.loadImageEvidence(task, run.id).catch(() => [])
    if (images.length) {
      const [snapshots, claims] = await Promise.all([
        ledger.loadSnapshots(task, run.id),
        ledger.loadClaims(task, run.id),
      ])
      const verified = await verifyClaimsAsync(
        claims,
        new Map(snapshots.map(snapshot => [snapshot.id, snapshot])),
        new Map(images.map(image => [image.id, image])),
        file => ledger.loadImageFile(task, run.id, file),
      )
      const broken = verified.flatMap(claim => claim.citations
        .filter(citation => citation.citationKind === 'image' && citation.status !== 'image_verified')
        .map(citation => citation.sourceId))
      console.log(broken.length
        ? '图像证据 ' + images.length + ' 条，未通过完整性核验：' + [...new Set(broken)].join(', ')
        : '图像证据 ' + images.length + ' 条，文件与哈希核验全部通过')
    }
    return
  }

  const [a, b] = await Promise.all([
    ledger.loadRun(task, values['run-a'] as string),
    ledger.loadRun(task, values['run-b'] as string),
  ])
  if (a.status !== 'done' || b.status !== 'done') throw new Error('compare 需要两个已完成的运行')
  const [baseline, current] = await Promise.all([ledger.loadSnapshots(task, a.id), ledger.loadSnapshots(task, b.id)])
  const [baselineImages, currentImages] = await Promise.all([
    ledger.loadImageEvidence(task, a.id).catch(() => []),
    ledger.loadImageEvidence(task, b.id).catch(() => []),
  ])
  const { added, changed, missing, unchanged, images } = diffRuns(baseline, current, baselineImages, currentImages)
  console.log('新增 ' + added.length + '，内容变化 ' + changed.length + '，缺失 ' + missing.length + '，未变 ' + unchanged.length)
  for (const url of added) console.log(terminalText('  + ' + url))
  for (const url of changed) console.log(terminalText('  ~ ' + url))
  for (const url of missing) console.log(terminalText('  - ' + url))
  if (images) {
    const keyLabel = (key: string) => {
      const [page, image] = key.split('\u0000')
      return terminalText(image + '（页 ' + page + '）')
    }
    console.log('图像证据：新增 ' + images.added.length + '，变化 ' + images.changed.length + '，移除 ' + images.removed.length + '，未变 ' + images.same.length)
    for (const key of images.added) console.log(terminalText('  +图 ' + keyLabel(key)))
    for (const key of images.changed) console.log(terminalText('  ~图 ' + keyLabel(key)))
    for (const key of images.removed) console.log(terminalText('  -图 ' + keyLabel(key)))
    for (const entry of images.uncaptured) {
      console.log(terminalText('  !图 ' + entry.pageUrl + ' 仅运行 ' + entry.run + ' 采到（另一版本未采集）'))
    }
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(terminalText(message))
  process.exitCode = message.includes('任务已取消') ? 130 : 1
})
