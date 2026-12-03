import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { loadCliConfig, terminalText } from './cli.ts'
import { diffRuns } from './research/diff.ts'
import { createLedger } from './research/ledger.ts'
import { writeRunReport } from './research/report.ts'
import { runResearch, validateResearchTask } from './research/runner.ts'

const usage = [
  'npm run research -- run --task-file <任务 JSON> --root <账本目录>',
  'npm run research -- verify --task <id> --run <id> --root <账本目录>',
  'npm run research -- compare --task <id> --run-a <id> --run-b <id> --root <账本目录>',
].join('\n')

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv
  if (command === '--help' || command === '-h' || args.includes('--help')) {
    console.log(usage)
    return
  }

  const flags = command === 'run' ? ['task-file', 'root']
    : command === 'verify' ? ['task', 'run', 'root']
      : command === 'compare' ? ['task', 'run-a', 'run-b', 'root'] : undefined
  if (!flags) throw new Error(usage)
  const { values } = parseArgs({ args, options: Object.fromEntries(flags.map(flag => [flag, { type: 'string' }])) })
  for (const flag of flags) {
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
    const controller = new AbortController()
    const interrupt = () => controller.abort(new Error('任务已取消'))
    process.once('SIGINT', interrupt)
    try {
      const run = await runResearch(task, {
        llm, apiKey: webOptions.apiKey, renderer: webOptions.renderer, root, model: process.env.DEEPSEEK_MODEL?.trim(),
        signal: controller.signal,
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
    return
  }

  const [a, b] = await Promise.all([
    ledger.loadRun(task, values['run-a'] as string),
    ledger.loadRun(task, values['run-b'] as string),
  ])
  if (a.status !== 'done' || b.status !== 'done') throw new Error('compare 需要两个已完成的运行')
  const [baseline, current] = await Promise.all([ledger.loadSnapshots(task, a.id), ledger.loadSnapshots(task, b.id)])
  const { added, changed, missing, unchanged } = diffRuns(baseline, current)
  console.log('新增 ' + added.length + '，内容变化 ' + changed.length + '，缺失 ' + missing.length + '，未变 ' + unchanged.length)
  for (const url of added) console.log(terminalText('  + ' + url))
  for (const url of changed) console.log(terminalText('  ~ ' + url))
  for (const url of missing) console.log(terminalText('  - ' + url))
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(terminalText(message))
  process.exitCode = message.includes('任务已取消') ? 130 : 1
})
