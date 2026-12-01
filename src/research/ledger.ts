import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { EvidenceClaim, ResearchRun, ResearchTask, SourceSnapshot } from './types.ts'

export function randomId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`
}

export interface Ledger {
  root: string
  saveTask(task: ResearchTask): Promise<void>
  loadTask(id: string): Promise<ResearchTask>
  startRun(taskId: string): Promise<ResearchRun>
  loadRun(taskId: string, runId: string): Promise<ResearchRun>
  saveSnapshot(taskId: string, runId: string, snapshot: SourceSnapshot): Promise<void>
  loadSnapshots(taskId: string, runId: string): Promise<SourceSnapshot[]>
  saveClaims(taskId: string, runId: string, claims: readonly EvidenceClaim[]): Promise<void>
  loadClaims(taskId: string, runId: string): Promise<EvidenceClaim[]>
  finishRun(taskId: string, runId: string, status: ResearchRun['status'], error?: string): Promise<void>
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, 2), 'utf8')
}

export function createLedger(root: string): Ledger {
  const runDir = (taskId: string, runId: string) => join(root, taskId, 'runs', runId)
  return {
    root,
    async saveTask(task) { await writeJson(join(root, task.id, 'task.json'), task) },
    async loadTask(id) { return JSON.parse(await readFile(join(root, id, 'task.json'), 'utf8')) },
    async loadRun(taskId, runId) { return JSON.parse(await readFile(join(runDir(taskId, runId), 'run.json'), 'utf8')) },
    async startRun(taskId) {
      const run: ResearchRun = { id: randomId('run'), taskId, startedAt: new Date().toISOString(), model: '', promptVersion: '', status: 'running', searchQueries: [], fetches: [] }
      await writeJson(join(runDir(taskId, run.id), 'run.json'), run)
      return run
    },
    async saveSnapshot(taskId, runId, snapshot) { await writeJson(join(runDir(taskId, runId), 'sources', `${snapshot.id}.json`), snapshot) },
    async loadSnapshots(taskId, runId) {
      const dir = join(runDir(taskId, runId), 'sources')
      const { readdir } = await import('node:fs/promises')
      const names = await readdir(dir).catch(() => [])
      return Promise.all(names.filter(n => n.endsWith('.json')).map(n => readFile(join(dir, n), 'utf8').then(JSON.parse)))
    },
    async saveClaims(taskId, runId, claims) { await writeJson(join(runDir(taskId, runId), 'claims.json'), claims) },
    async loadClaims(taskId, runId) { return JSON.parse(await readFile(join(runDir(taskId, runId), 'claims.json'), 'utf8')) },
    async finishRun(taskId, runId, status, error) {
      const path = join(runDir(taskId, runId), 'run.json')
      const run: ResearchRun = JSON.parse(await readFile(path, 'utf8'))
      run.status = status
      run.finishedAt = new Date().toISOString()
      if (error !== undefined) run.error = error
      await writeJson(path, run)
    },
  }
}
