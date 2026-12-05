// 同址换图演示：同一网页 URL、同一图片 URL，两次运行之间只替换海报字节。
// 运行：DSH_ALLOW_LOOPBACK=1 node --env-file-if-exists=.env examples/visual-demo.ts （npm run demo:visual）
// 断言：双版本简报各自答对日期、断网可重建、compare 报告换图、损坏检测在隔离副本执行。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLedger } from '../src/research/ledger.ts'
import { runResearch } from '../src/research/runner.ts'
import { writeRunReport } from '../src/research/report.ts'
import { diffRuns } from '../src/research/diff.ts'
import { compileMockVision } from '../src/research/vision.ts'
import { createDemoLlm } from './mock-llm.ts'
import { makePosterPng } from '../scripts/png.ts'

const results: { name: string; ok: boolean; detail?: string }[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''))
}

const root = await mkdtemp(join(tmpdir(), 'visual-demo-'))
let posterA = makePosterPng({ deadline: '2026-12-31', label: 'DEADLINE' })
let posterB = makePosterPng({ deadline: '2027-03-01', label: 'DEADLINE' })
const indexHtml = `<!doctype html>
<html><head><meta charset="utf-8"><title>招生海报更新说明</title></head>
<body>
  <h1>招生海报更新说明</h1>
  <p>本页展示最新一版招生海报。报名安排以海报为准，请注意图中内容。</p>
  <img src="/poster.png">
</body></html>`
let poster = posterA
await writeFile(join(root, 'index.html'), indexHtml)
await writeFile(join(root, 'poster.png'), poster)

const server = createServer((request, response) => {
  if (request.url === '/poster.png') {
    response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': poster.length })
    response.end(poster)
    return
  }
  if (request.url === '/robots.txt' || request.url === '/') {
    if (request.url === '/robots.txt') {
      response.writeHead(404, { 'Content-Type': 'text/plain' })
      response.end('')
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(indexHtml)
    return
  }
  response.writeHead(404)
  response.end()
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const address = server.address() as { port: number }
const pageUrl = `http://127.0.0.1:${address.port}/`
const posterUrl = `http://127.0.0.1:${address.port}/poster.png`
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

const task = {
  id: 'visual-demo',
  question: '招生海报中的报名截止日期是哪一天？只回答日期。',
  sourceUrl: pageUrl,
  searchLimit: 0,
  readLimit: 3,
}

const mockVision = () => compileMockVision([
  { sha256: sha(posterA), observation: '海报显示报名截止日期是 2026-12-31。' },
  { sha256: sha(posterB), observation: '海报显示报名截止日期是 2027-03-01。' },
])
const llm = createDemoLlm({ answerSource: 'image', answerPattern: /(\d{4}-\d{2}-\d{2})/ })
const options = { llm, apiKey: 'demo', root, vision: mockVision() }

console.log('页面 ' + pageUrl + '（网页 URL 与图片 URL 在两次运行间保持不变）')

// 版本 A
const runA = await runResearch(task, { ...options, vision: mockVision() })
const ledger = createLedger(root)
const reportA = await readFile(join(root, task.id, 'runs', runA.id, 'report.md'), 'utf8')
check('版本 A 简报答对日期 2026-12-31', reportA.includes('2026-12-31'))
const bytesA = await ledger.loadImageFile(task.id, runA.id, 'images/e1.png')
check('版本 A 图像证据落盘', sha(bytesA) === sha(posterA))

// 同址换图：只替换海报字节
poster = posterB
await writeFile(join(root, 'poster.png'), poster)
const runB = await runResearch(task, { ...options, vision: mockVision() })
const reportB = await readFile(join(root, task.id, 'runs', runB.id, 'report.md'), 'utf8')
check('版本 B 简报答对日期 2027-03-01', reportB.includes('2027-03-01'))
const bytesB = await ledger.loadImageFile(task.id, runB.id, 'images/e1.png')
check('两版各自保留自己的图片字节', sha(bytesA) !== sha(bytesB) && sha(bytesB) === sha(posterB))

// 断网重建（关闭服务器）
await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
await writeRunReport(ledger, runA)
await writeRunReport(ledger, runB)
const rebuiltA = await readFile(join(root, task.id, 'runs', runA.id, 'report.md'), 'utf8')
const rebuiltB = await readFile(join(root, task.id, 'runs', runB.id, 'report.md'), 'utf8')
check('断网后版本 A 简报重建且保留 2026-12-31', rebuiltA.includes('2026-12-31'))
check('断网后版本 B 简报重建且保留 2027-03-01', rebuiltB.includes('2027-03-01'))

// compare 报告换图
const [snapA, snapB] = await Promise.all([ledger.loadSnapshots(task.id, runA.id), ledger.loadSnapshots(task.id, runB.id)])
const [imgA, imgB] = await Promise.all([ledger.loadImageEvidence(task.id, runA.id), ledger.loadImageEvidence(task.id, runB.id)])
const diff = diffRuns(snapA, snapB, imgA, imgB)
check('compare 正文未变', diff.changed.length === 0 && diff.unchanged.length === 1)
check('compare 报告图像变化（换图）', diff.images?.changed.length === 1 && diff.images.changed[0].includes(posterUrl))

// 损坏检测：在隔离账本副本执行，正式演示产物保持不变
const corruptRoot = root + '-corrupt'
await rm(corruptRoot, { recursive: true, force: true })
await cp(join(root, task.id), join(corruptRoot, task.id), { recursive: true })
await writeFile(join(corruptRoot, task.id, 'runs', runA.id, 'images', 'e1.png'), Buffer.from('corrupted-bytes'))
const corruptVerify = spawnSync(process.execPath, [
  fileURLToPath(new URL('../src/research-cli.ts', import.meta.url)),
  'verify', '--task', task.id, '--run', runA.id, '--root', corruptRoot,
], { encoding: 'utf8' })
check('隔离副本 verify 返回非零退出码', corruptVerify.status !== 0, 'exit ' + corruptVerify.status)
check('损坏 verify 指出证据编号 e1', /e1/.test(corruptVerify.stderr + corruptVerify.stdout))
const intactA = await ledger.loadImageFile(task.id, runA.id, 'images/e1.png')
check('正式版本 A 图像在损坏检测后仍完好', sha(intactA) === sha(posterA))

console.log('')
console.log('账本目录 ' + root + '（任务 ' + task.id + '）')
console.log('  A 运行 ' + runA.id + ' · 简报 ' + join(root, task.id, 'runs', runA.id, 'report.md'))
console.log('  B 运行 ' + runB.id + ' · 简报 ' + join(root, task.id, 'runs', runB.id, 'report.md'))
console.log('离线核验与对比（可复制执行）：')
console.log('  npm run research -- verify --task ' + task.id + ' --run ' + runA.id + ' --root ' + root)
console.log('  npm run research -- compare --task ' + task.id + ' --run-a ' + runA.id + ' --run-b ' + runB.id + ' --root ' + root)
console.log('损坏检测副本 ' + corruptRoot + '（images/e1.png 已故意损坏，可对 --run ' + runA.id + ' 复跑 verify 观察报错）')
const failed = results.filter(result => !result.ok)
if (failed.length) {
  console.error('演示未通过：' + failed.map(result => result.name).join('；'))
  process.exitCode = 1
} else {
  console.log('演示通过（' + results.length + ' 项断言）')
}
