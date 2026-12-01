import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { diffRuns } from './research/diff.ts'
import { createLedger } from './research/ledger.ts'
import { renderReport } from './research/report.ts'
import { verifyClaim } from './research/verify.ts'

function arg(args: string[], name: string): string {
  const i = args.indexOf(name)
  if (i < 0 || i + 1 >= args.length) throw new Error(`缺少参数 ${name}`)
  return args[i + 1]
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv
  if (command === 'verify') {
    const taskId = arg(rest, '--task')
    const runId = arg(rest, '--run')
    const root = arg(rest, '--root')
    const ledger = createLedger(root)
    const task = await ledger.loadTask(taskId)
    const run = await ledger.loadRun(taskId, runId)
    const snapshots = await ledger.loadSnapshots(taskId, runId)
    const byId = new Map(snapshots.map(s => [s.id, s]))
    const claims = (await ledger.loadClaims(taskId, runId)).map(c => verifyClaim(c, byId))
    const report = renderReport(run, task, snapshots, claims)
    await writeFile(join(root, taskId, 'runs', runId, 'report.md'), report, 'utf8')
  } else if (command === 'compare') {
    const taskId = arg(rest, '--task')
    const runA = arg(rest, '--run-a')
    const runB = arg(rest, '--run-b')
    const root = arg(rest, '--root')
    const ledger = createLedger(root)
    const a = await ledger.loadSnapshots(taskId, runA)
    const b = await ledger.loadSnapshots(taskId, runB)
    const d = diffRuns(a, b)
    console.log(`新增 ${d.added.length}，内容变化 ${d.changed.length}，缺失 ${d.missing.length}，未变 ${d.unchanged.length}`)
    for (const url of d.added) console.log(`  + ${url}`)
    for (const url of d.changed) console.log(`  ~ ${url}`)
    for (const url of d.missing) console.log(`  - ${url}`)
  } else {
    throw new Error('用法：research-cli.ts verify --task <id> --run <id> --root <dir> | compare --task <id> --run-a <id> --run-b <id> --root <dir>')
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1) })
