import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { EvidenceClaim, ImageEvidence, ResearchRun, ResearchTask, SourceSnapshot } from './types.ts'

export function assertResearchId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)) {
    throw new Error('研究 ID 必须由 1–64 位字母、数字、连字符或下划线组成，并以字母或数字开头')
  }
}

export interface Ledger {
  root: string
  saveTask(task: ResearchTask): Promise<void>
  loadTask(id: string): Promise<ResearchTask>
  startRun(taskId: string, metadata?: { task?: ResearchTask; model?: string; promptVersion?: string }): Promise<ResearchRun>
  loadRun(taskId: string, runId: string): Promise<ResearchRun>
  saveRun(run: ResearchRun): Promise<void>
  saveSnapshot(taskId: string, runId: string, snapshot: SourceSnapshot): Promise<void>
  loadSnapshots(taskId: string, runId: string): Promise<SourceSnapshot[]>
  saveClaims(taskId: string, runId: string, claims: readonly EvidenceClaim[]): Promise<void>
  loadClaims(taskId: string, runId: string): Promise<EvidenceClaim[]>
  saveAnswer(taskId: string, runId: string, answer: string): Promise<void>
  loadAnswer(taskId: string, runId: string): Promise<string>
  saveReport(taskId: string, runId: string, report: string): Promise<void>
  loadReport(taskId: string, runId: string): Promise<string>
  saveImageEvidence(taskId: string, runId: string, evidence: ImageEvidence, bytes: Buffer): Promise<void>
  loadImageEvidence(taskId: string, runId: string): Promise<ImageEvidence[]>
  loadImageFile(taskId: string, runId: string, file: string): Promise<Buffer>
  finishRun(taskId: string, runId: string, status: ResearchRun['status'], error?: string): Promise<void>
}

async function writeAtom(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, data)
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

function writeJson(path: string, value: unknown): Promise<void> {
  return writeAtom(path, JSON.stringify(value, null, 2))
}

function writeText(path: string, text: string): Promise<void> {
  return writeAtom(path, text)
}

const imageExtensions: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
}

export function createLedger(root: string): Ledger {
  const taskDir = (id: string) => {
    assertResearchId(id)
    return join(root, id)
  }
  const runDir = (taskId: string, runId: string) => {
    assertResearchId(runId)
    return join(taskDir(taskId), 'runs', runId)
  }
  const ledger: Ledger = {
    root,
    async saveTask(task) { await writeJson(join(taskDir(task.id), 'task.json'), task) },
    async loadTask(id) { return JSON.parse(await readFile(join(taskDir(id), 'task.json'), 'utf8')) },
    async loadRun(taskId, runId) { return JSON.parse(await readFile(join(runDir(taskId, runId), 'run.json'), 'utf8')) },
    async saveRun(run) { await writeJson(join(runDir(run.taskId, run.id), 'run.json'), run) },
    async startRun(taskId, metadata = {}) {
      const task = metadata.task ?? await ledger.loadTask(taskId)
      const run: ResearchRun = {
        id: 'run-' + randomUUID(), taskId, task, startedAt: new Date().toISOString(),
        model: metadata.model ?? '', promptVersion: metadata.promptVersion ?? '',
        status: 'running', searchQueries: [], fetches: [],
      }
      await ledger.saveRun(run)
      return run
    },
    async saveSnapshot(taskId, runId, snapshot) {
      assertResearchId(snapshot.id)
      await writeJson(join(runDir(taskId, runId), 'sources', snapshot.id + '.json'), snapshot)
    },
    async loadSnapshots(taskId, runId) {
      const dir = join(runDir(taskId, runId), 'sources')
      const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      return Promise.all(names.filter(name => name.endsWith('.json')).sort((a, b) => Number(a.slice(1, -5)) - Number(b.slice(1, -5))).map(name =>
        readFile(join(dir, name), 'utf8').then(JSON.parse),
      ))
    },
    async saveClaims(taskId, runId, claims) { await writeJson(join(runDir(taskId, runId), 'claims.json'), claims) },
    async loadClaims(taskId, runId) { return JSON.parse(await readFile(join(runDir(taskId, runId), 'claims.json'), 'utf8')) },
    async saveAnswer(taskId, runId, answer) { await writeText(join(runDir(taskId, runId), 'answer.md'), answer + '\n') },
    async loadAnswer(taskId, runId) { return await readFile(join(runDir(taskId, runId), 'answer.md'), 'utf8') },
    async saveReport(taskId, runId, report) { await writeText(join(runDir(taskId, runId), 'report.md'), report) },
    async loadReport(taskId, runId) { return await readFile(join(runDir(taskId, runId), 'report.md'), 'utf8') },
    async saveImageEvidence(taskId, runId, evidence, bytes) {
      assertResearchId(evidence.id)
      const dir = runDir(taskId, runId)
      await writeAtom(join(dir, evidence.file), bytes)
      const manifest = join(dir, 'images', 'evidence.json')
      const existing = await ledger.loadImageEvidence(taskId, runId)
      const byId = new Map(existing.map(item => [item.id, item]))
      byId.set(evidence.id, evidence)
      await writeJson(manifest, [...byId.values()])
    },
    async loadImageEvidence(taskId, runId) {
      const manifest = join(runDir(taskId, runId), 'images', 'evidence.json')
      try {
        return JSON.parse(await readFile(manifest, 'utf8')) as ImageEvidence[]
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
      }
    },
    async loadImageFile(taskId, runId, file) {
      if (file.includes('..') || file.startsWith('/')) throw new Error('图像文件路径必须是运行目录内的相对路径')
      return await readFile(join(runDir(taskId, runId), file))
    },
    async finishRun(taskId, runId, status, error) {
      const run = await ledger.loadRun(taskId, runId)
      await ledger.saveRun({ ...run, status, error, finishedAt: new Date().toISOString() })
    },
  }
  return ledger
}
