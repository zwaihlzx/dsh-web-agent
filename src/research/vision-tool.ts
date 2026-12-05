import { createHash } from 'node:crypto'
import type { AgentTool } from '../core/types.ts'
import { ToolExecutionError } from '../core/tools/execution-error.ts'
import type { Ledger } from './ledger.ts'
import type { ImageEvidence, ResearchTask, SourceSnapshot } from './types.ts'
import type { VisionClient } from './vision.ts'
import type { ImageSource } from '../web/images.ts'

export interface VisionPlan {
  budgetPerPage: number
  budgetTotal: number
}

export interface ReadImageInputs {
  snapshots: ReadonlyMap<string, SourceSnapshot>
  task: ResearchTask
  ledger: Ledger
  taskId: string
  runId: string
  vision: VisionClient
  images: ImageSource
  plan?: Partial<VisionPlan>
  onEvidence?: (evidence: ImageEvidence) => void
}

const defaultPlan: VisionPlan = { budgetPerPage: 3, budgetTotal: 6 }
const imageExtensions: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
}

function relevanceScore(candidate: { alt?: string; context?: string }, question: string): number {
  const q = question.toLowerCase()
  const text = ((candidate.alt ?? '') + ' ' + (candidate.context ?? '')).toLowerCase()
  const tokens = text.match(/[\p{L}\p{N}]{2,}/gu) ?? []
  let score = 0
  for (const token of tokens) {
    if (q.includes(token)) score += token.length >= 4 ? 2 : 1
  }
  return score
}

/**
 * read_image 工具：对本次运行已读网页的候选图做相关性排序（预算内），
 * 逐张下载 → 先落盘（字节 + 证据元数据）→ 再视觉识别 → 回写观察。
 * 返回证据编号与观察文本；模型据此用 submit_claim 的 image 引用取证。
 */
export function createReadImageTool(inputs: ReadImageInputs): AgentTool {
  const plan = { ...defaultPlan, ...inputs.plan }
  const pageAttempts = new Map<string, number>()
  const readUrls = new Set<string>()
  let evidenceCounter = 0
  const onEvidence = inputs.onEvidence ?? (() => {})
  return {
    name: 'read_image',
    description: '从本次运行已读取的网页中选择与问题最相关的图片（自动按图注与上下文排序），下载并交给视觉模型识别，返回证据编号与观察结果。仅当问题明确指向图片、或正文缺少回答问题所需事实时调用。每页最多 ' + plan.budgetPerPage + ' 张、每次运行最多 ' + plan.budgetTotal + ' 张。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_args, context) {
      if (readUrls.size >= plan.budgetTotal) {
        throw new ToolExecutionError('image_budget', `图像识别预算已用完：每次运行最多 ${plan.budgetTotal} 张`)
      }
      const candidates = [...inputs.snapshots.values()].flatMap(snapshot =>
        (snapshot.images ?? []).map(candidate => ({ snapshot, candidate })))
      if (!candidates.length) {
        return JSON.stringify({ images: [] })
      }
      // 已读过的候选（同快照 + 同图片 URL）不重复下载识别。
      const fresh = candidates.filter(({ snapshot, candidate }) => !readUrls.has(snapshot.id + '\u0000' + candidate.url))
      // 每页内按相关性排序，取前 budgetPerPage 张（页内不足时全取，纯海报页无 alt 也能选中），总量受 budgetTotal 限制。
      const remainingByPage = new Map(pageAttempts)
      const selected: { snapshot: SourceSnapshot; candidate: NonNullable<SourceSnapshot['images']>[number] }[] = []
      for (const snapshot of inputs.snapshots.values()) {
        if (selected.length + readUrls.size >= plan.budgetTotal) break
        const pageCandidates = fresh
          .filter(entry => entry.snapshot.id === snapshot.id)
          .map(entry => ({ candidate: entry.candidate, score: relevanceScore(entry.candidate, inputs.task.question) }))
          .sort((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id, 'en', { numeric: true }))
        const used = remainingByPage.get(snapshot.url) ?? 0
        const take = Math.min(plan.budgetPerPage - used, pageCandidates.length, plan.budgetTotal - selected.length - readUrls.size)
        for (const { candidate } of pageCandidates.slice(0, take)) selected.push({ snapshot, candidate })
        remainingByPage.set(snapshot.url, used + take)
      }
      interface ImageToolResult {
        id: string
        pageUrl: string
        imageUrl: string
        mediaType: string
        sha256: string
        observed: boolean
        observation?: string
        error?: string
      }
      const results: ImageToolResult[] = []
      const failures: { imageUrl: string; error: string }[] = []
      let anyObserved = false
      for (const { snapshot, candidate } of selected) {
        context.signal.throwIfAborted()
        readUrls.add(snapshot.id + '\u0000' + candidate.url)
        pageAttempts.set(snapshot.url, (pageAttempts.get(snapshot.url) ?? 0) + 1)
        let downloaded: Awaited<ReturnType<ImageSource['fetch']>>
        try {
          downloaded = await inputs.images.fetch(candidate.url, context.signal)
        } catch (error) {
          context.signal.throwIfAborted()
          failures.push({ imageUrl: candidate.url, error: error instanceof Error ? error.message : String(error) })
          continue
        }
        const id = 'e' + (++evidenceCounter)
        const sha256 = createHash('sha256').update(downloaded.bytes).digest('hex')
        const extension = imageExtensions[downloaded.mediaType] ?? 'img'
        const evidence: ImageEvidence = {
          id,
          snapshotId: snapshot.id,
          pageUrl: snapshot.url,
          imageUrl: downloaded.finalUrl,
          alt: candidate.alt,
          context: candidate.context,
          capturedAt: new Date().toISOString(),
          mediaType: downloaded.mediaType,
          byteSize: downloaded.bytes.length,
          sha256,
          file: `images/${id}.${extension}`,
          visionStatus: 'captured',
        }
        // 先落盘，再读图：图片字节与元数据此时已持久化；onEvidence 只在最终状态回调。
        await inputs.ledger.saveImageEvidence(inputs.taskId, inputs.runId, evidence, downloaded.bytes)
        const question = '请观察这张图片并回答问题：' + inputs.task.question +
          '。只描述图中可见的内容；如果图片模糊、损坏或无法辨认，请说明。'
        const observation = await inputs.vision.observe(downloaded.bytes, downloaded.mediaType, question, context.signal)
        if (observation.error || !observation.text.trim()) {
          const updated: ImageEvidence = {
            ...evidence,
            visionStatus: 'failed',
            visionModel: observation.model,
            visionError: observation.error ?? '视觉模型未返回观察文本',
          }
          await inputs.ledger.saveImageEvidence(inputs.taskId, inputs.runId, updated, downloaded.bytes)
          onEvidence(updated)
          results.push({
            id, pageUrl: snapshot.url, imageUrl: evidence.imageUrl, mediaType: downloaded.mediaType,
            sha256, observed: false, error: updated.visionError,
          })
          continue
        }
        const updated: ImageEvidence = {
          ...evidence,
          visionStatus: 'observed',
          observation: observation.text,
          visionModel: observation.model,
        }
        await inputs.ledger.saveImageEvidence(inputs.taskId, inputs.runId, updated, downloaded.bytes)
        onEvidence(updated)
        anyObserved = true
        results.push({
          id, pageUrl: snapshot.url, imageUrl: evidence.imageUrl, mediaType: downloaded.mediaType,
          sha256, observed: true, observation: observation.text,
        })
      }
      if (!anyObserved && results.length) {
        throw new ToolExecutionError('vision_unavailable', '视觉模型不可用：' + (results[0].error ?? '没有可用的观察结果') + '（图像字节已保存在证据账本）')
      }
      return JSON.stringify({ images: results, ...(failures.length ? { failures } : {}) })
    },
  }
}
