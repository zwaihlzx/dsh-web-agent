import { Agent } from '../core/index.ts'
import type { Llm } from '../core/index.ts'
import { webPlugin } from '../web/plugin.ts'
import { createLedger } from './ledger.ts'
import { snapshotFromRaw } from './snapshot.ts'
import { submitClaimTool } from './claims-tool.ts'
import type { EvidenceClaim, RawPage, ResearchRun, ResearchTask } from './types.ts'

export async function runResearch(task: ResearchTask, options: {
  llm: Llm
  apiKey: string
  root: string
  model?: string
  readPage?: Parameters<typeof webPlugin>[0]['readPage']
}): Promise<ResearchRun> {
  const ledger = createLedger(options.root)
  await ledger.saveTask(task)
  const run = await ledger.startRun(task.id)
  const rawPages: RawPage[] = []
  const claims: EvidenceClaim[] = []
  const agent = new Agent({
    llm: options.llm,
    plugins: [webPlugin({
      apiKey: options.apiKey,
      readPage: options.readPage,
      onRead: raw => rawPages.push(raw),
      allowHosts: task.siteAllowlist,
    })],
    tools: [submitClaimTool(c => claims.push(c))],
    maxSteps: 8,
  })
  await agent.run(task.question)
  // Fix 2: save each snapshot to the ledger, not just in memory.
  for (let i = 0; i < rawPages.length; i++) {
    await ledger.saveSnapshot(task.id, run.id, snapshotFromRaw(rawPages[i], `s${i + 1}`))
  }
  await ledger.saveClaims(task.id, run.id, claims)
  await ledger.finishRun(task.id, run.id, 'done')
  // Fix 1: re-load the run so the returned object has status 'done' + finishedAt.
  return await ledger.loadRun(task.id, run.id)
}
