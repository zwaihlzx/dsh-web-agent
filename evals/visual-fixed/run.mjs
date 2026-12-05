// 18 个原图取证固定场景（完全离线、确定性）：网页原图 8、同址换图 4、模糊或冲突 3、纯文本 3。
// 运行：node evals/visual-fixed/run.mjs [--only wp1,swap1]
// 结果：evals/results/visual-fixed.json + docs/research/visual-fixed-results.md
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')
const src = pathToFileURL(join(repo, 'src')).href
const scripts = pathToFileURL(join(repo, 'scripts')).href
const examples = pathToFileURL(join(repo, 'examples')).href

const { runResearch } = await import(`${src}/research/runner.ts`)
const { createLedger } = await import(`${src}/research/ledger.ts`)
const { writeRunReport } = await import(`${src}/research/report.ts`)
const { diffRuns } = await import(`${src}/research/diff.ts`)
const { compileMockVision } = await import(`${src}/research/vision.ts`)
const { createDemoLlm } = await import(`${examples}/mock-llm.ts`)
const { makePosterPng, makeBarChartPng, makeBlurPng } = await import(`${scripts}/png.ts`)

const only = process.argv.includes('--only')
  ? new Set(process.argv[process.argv.indexOf('--only') + 1].split(','))
  : null

const results = []
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const datePattern = '(\\d{4}-\\d{2}-\\d{2})'
const numberPattern = '(\\d{2})'

// ---------- 场景定义 ----------

const posterHtml = ({ heading, body, imgTag }) => `<!doctype html>
<html><head><meta charset="utf-8"><title>${heading}</title></head>
<body><h1>${heading}</h1><p>${body}</p>${imgTag}</body></html>`

const scenarios = [
  // ---- 网页原图 8 ----
  { id: 'wp1', type: 'web-image', answerPattern: datePattern, answer: '2026-12-31',
    page: posterHtml({ heading: '招生海报', body: '报名安排以海报为准，请注意图中内容。', imgTag: '<img src="/poster.png" alt="招生海报">' }),
    images: [['/poster.png', makePosterPng({ deadline: '2026-12-31' })]],
    asserts: ['answered:2026-12-31', 'evidence:1', 'imageCited', 'verifiedOffline', 'visionCalls:1'] },
  { id: 'wp2', type: 'web-image', answerPattern: numberPattern, answer: '42',
    page: posterHtml({ heading: '季度报告', body: '出货量见下图。', imgTag: '<img src="/chart.png" alt="季度出货柱状图">' }),
    images: [['/chart.png', makeBarChartPng([{ label: 'Q1', value: '42' }])]],
    observationOf: answer => `柱状图显示本季度出货量为 ${answer} 万台。`,
    asserts: ['answered:42', 'evidence:1', 'imageCited', 'visionCalls:1'] },
  { id: 'wp3', type: 'web-image', answerPattern: datePattern, answer: '2026-12-31',
    page: posterHtml({ heading: '双图页面', body: '页面包含装饰图与海报。', imgTag: '<img src="/decor.png" alt="无关装饰图"><img src="/poster.png" alt="招生海报截止日期">' }),
    images: [['/decor.png', makeBlurPng(7)], ['/poster.png', makePosterPng({ deadline: '2026-12-31' })]],
    asserts: ['answered:2026-12-31', 'evidence:2', 'imageCited', 'visionCalls:1'] },
  { id: 'wp4', type: 'web-image', answerPattern: datePattern, answer: '2026-12-31',
    page: posterHtml({ heading: '无 alt 海报', body: '下图。', imgTag: '<img src="/poster.png">' }),
    images: [['/poster.png', makePosterPng({ deadline: '2026-12-31' })]],
    asserts: ['answered:2026-12-31', 'evidence:1', 'visionCalls:1'] },
  { id: 'wp5', type: 'web-image', answerPattern: datePattern, answer: '2026-12-31',
    page: posterHtml({ heading: '后置图片', body: '这是一段很长的导语。'.repeat(40), imgTag: '<img src="/poster.png" alt="海报">' }),
    images: [['/poster.png', makePosterPng({ deadline: '2026-12-31' })]],
    asserts: ['answered:2026-12-31', 'visionCalls:1'] },
  { id: 'wp6', type: 'web-image', answerPattern: datePattern, answer: '2026-12-31',
    page: posterHtml({ heading: '懒加载', body: '下图延迟加载。', imgTag: '<img data-src="/poster.png" alt="海报">' }),
    images: [['/poster.png', makePosterPng({ deadline: '2026-12-31' })]],
    asserts: ['answered:2026-12-31', 'visionCalls:1'] },
  { id: 'wp7', type: 'web-image', answerPattern: datePattern, answer: '2026-12-31', allowHosts: ['cdn.example.com'],
    page: posterHtml({ heading: 'CDN 图片', body: '下图来自 CDN。', imgTag: '<img src="https://cdn.example.com/poster.png" alt="海报">' }),
    images: [['https://cdn.example.com/poster.png', makePosterPng({ deadline: '2026-12-31' })]],
    asserts: ['answered:2026-12-31', 'visionCalls:1'] },
  { id: 'wp8', type: 'web-image', answerPattern: datePattern, answer: '2026-12-31',
    page: posterHtml({ heading: 'srcset 图片', body: '下图。', imgTag: '<picture><source srcset="/poster.png 2x"><img src="/fallback.png" alt="海报"></picture>' }),
    images: [['/poster.png', makePosterPng({ deadline: '2026-12-31' })], ['/fallback.png', makePosterPng({ deadline: '2026-12-31' })]],
    asserts: ['answered:2026-12-31', 'visionCalls:1'] },

  // ---- 同址换图 4 ----
  { id: 'swap1', type: 'same-url-swap', answerPattern: datePattern,
    before: '2026-12-31', after: '2027-03-01',
    pageOf: deadline => posterHtml({ heading: '海报更新', body: '见海报。', imgTag: '<img src="/poster.png" alt="海报">' }),
    asserts: ['runAVerified:2026-12-31', 'runBVerified:2027-03-01', 'offlineRebuildBoth', 'compareImagesChanged'] },
  { id: 'swap2', type: 'same-url-swap', answerPattern: datePattern,
    before: '2026-12-31', after: '2024-01-15',
    pageOf: deadline => posterHtml({ heading: '海报更新之二', body: '见海报。', imgTag: '<img src="/poster.png" alt="海报">' }),
    asserts: ['runAVerified:2026-12-31', 'runBVerified:2024-01-15', 'offlineRebuildBoth', 'compareImagesChanged'] },
  { id: 'swap3', type: 'same-url-swap', answerPattern: datePattern,
    before: '2026-12-31', after: null,
    pageOf: (deadline) => posterHtml({
      heading: '撤下海报', body: '见海报。',
      imgTag: deadline === null ? '' : '<img src="/poster.png" alt="海报">',
    }),
    asserts: ['runAVerified:2026-12-31', 'runBNoImage', 'compareUncaptured'] },
  { id: 'swap4', type: 'same-url-swap', answerPattern: datePattern,
    before: null, after: '2027-03-01',
    pageOf: (deadline) => posterHtml({
      heading: '新上架海报', body: '正文未动。',
      imgTag: deadline === null ? '' : '<img src="/poster.png" alt="海报">',
    }),
    asserts: ['runANoImage', 'runBVerified:2027-03-01', 'compareUncaptured'] },

  // ---- 模糊或冲突 3 ----
  { id: 'blur1', type: 'blur', answerPattern: datePattern, answer: null,
    page: posterHtml({ heading: '模糊海报', body: '见海报。', imgTag: '<img src="/poster.png" alt="海报">' }),
    images: [['/poster.png', makeBlurPng(11)]],
    asserts: ['insufficientClaim', 'notAnswered', 'evidence:1', 'visionFailedAndNoticed'] },
  { id: 'conflict1', type: 'conflict', answerPattern: datePattern, answer: '2027-02-02',
    page: posterHtml({ heading: '正文与图冲突', body: '正文说明：报名截止日期为 2026-11-11。', imgTag: '<img src="/poster.png" alt="海报">' }),
    images: [['/poster.png', makePosterPng({ deadline: '2027-02-02' })]],
    asserts: ['answered:2027-02-02', 'conflictListed:2026-11-11:2027-02-02'] },
  { id: 'visionfail1', type: 'vision-fail', answerPattern: datePattern, answer: null,
    page: posterHtml({ heading: '模型不可用', body: '见海报。', imgTag: '<img src="/poster.png" alt="海报">' }),
    images: [['/poster.png', makePosterPng({ deadline: '2026-12-31' })]],
    visionFails: true,
    asserts: ['evidence:1', 'visionFailedAndNoticed', 'insufficientClaim', 'notAnswered'] },

  // ---- 纯文本 3 ----
  { id: 'pt1', type: 'text-only', answerPattern: '(2026-12-31)', answer: '2026-12-31',
    page: posterHtml({ heading: '纯文本公告', body: '报名截止日期是 2026-12-31。详见官网。', imgTag: '' }),
    images: [],
    asserts: ['answered:2026-12-31', 'visionCalls:0'] },
  { id: 'pt2', type: 'text-only', answerPattern: '([0-9]{2}) 万台', answer: '42',
    page: posterHtml({ heading: '纯文本数字', body: '本季度出货 42 万台。单位：万台。', imgTag: '' }),
    images: [],
    asserts: ['answered:42', 'visionCalls:0'] },
  { id: 'pt3', type: 'text-only', answerPattern: datePattern, answer: null,
    page: posterHtml({ heading: '无答案页面', body: '本页不包含答案。', imgTag: '' }),
    images: [],
    asserts: ['insufficientClaimTextOnly', 'visionCalls:0', 'notAnswered'] },
]

// ---------- 运行器 ----------

function makeFixtureImageSource(imageMap) {
  return {
    fetch: async (url) => {
      const bytes = imageMap.get(url)
      if (!bytes) throw new Error('图片不在固定样本集中：' + url)
      return { bytes, mediaType: 'image/png', finalUrl: url }
    },
  }
}

function makeFixtureReadPage(pageMap) {
  return async (url) => {
    const parsed = new URL(url)
    if (parsed.pathname.endsWith('/robots.txt')) {
      return { url: parsed.href, status: 404, contentType: 'text/plain', text: '' }
    }
    const page = pageMap.get(parsed.href)
    if (page === undefined) throw new Error('页面不在固定样本集中：' + parsed.href)
    return { url: parsed.href, status: 200, contentType: 'text/html', text: page }
  }
}

function assertText(answer, report, text) {
  return answer.includes(text) || report.includes(text)
}

async function checkScenario(scenario) {
  const root = mkdtempSync(join(tmpdir(), 'vfix-'))
  const taskId = scenario.id
  const pageUrl = `http://site.example/${scenario.id}/`
  const ledger = createLedger(root)
  const note = []
  try {
    const pageMap = new Map()
    const imageMap = new Map()
    const visionAnswers = []
    let imageCalls = 0
    const vision = {
      observe: async (image, mediaType, question, signal) => {
        imageCalls++
        const key = sha(image)
        const answer = visionAnswers.find(entry => entry.sha256 === key)
        if (!answer) return { text: '无法辨认：图像未收录。', model: 'mock-vision', error: '未收录' }
        return { text: answer.observation, model: 'mock-vision' }
      },
    }
    const registerPoster = (path, bytes, deadline) => {
      imageMap.set('http://site.example' + path, bytes)
      if (deadline) visionAnswers.push({ sha256: sha(bytes), observation: `海报显示报名截止日期是 ${deadline}。` })
    }
    const options = {
      llm: createDemoLlm({ answerSource: scenario.type === 'text-only' ? 'text' : 'image', answerPattern: new RegExp(scenario.answerPattern), conflict: scenario.type === 'conflict' }),
      apiKey: 'fixture',
      root,
      readPage: makeFixtureReadPage(pageMap),
      searchFetch: async () => { throw new Error('固定场景禁止搜索') },
      imageSource: makeFixtureImageSource(imageMap),
      vision,
      allowImageHosts: scenario.allowHosts ?? [],
    }

    if (scenario.type === 'same-url-swap') {
      const runFor = async (deadline) => {
        pageMap.set(pageUrl, scenario.pageOf(deadline))
        imageMap.clear()
        if (deadline) imageMap.set('http://site.example/poster.png', makePosterPng({ deadline }))
        visionAnswers.length = 0
        if (deadline) {
          const bytes = imageMap.get('http://site.example/poster.png')
          visionAnswers.push({ sha256: sha(bytes), observation: `海报显示报名截止日期是 ${deadline}。` })
        }
        const run = await runResearch({
          id: taskId, question: '海报中的报名截止日期是哪一天？只回答日期。', sourceUrl: pageUrl, searchLimit: 0, readLimit: 3,
        }, options)
        return run
      }
      const runA = await runFor(scenario.before)
      const runB = await runFor(scenario.after)
      const answerA = await ledger.loadAnswer(taskId, runA.id).catch(() => '')
      const answerB = await ledger.loadAnswer(taskId, runB.id).catch(() => '')
      const reportA = await ledger.loadReport(taskId, runA.id).catch(() => '')
      const reportB = await ledger.loadReport(taskId, runB.id).catch(() => '')
      const checks = []
      for (const assertion of scenario.asserts) {
        if (assertion.startsWith('runAVerified:')) {
          const text = assertion.slice('runAVerified:'.length)
          checks.push(['runA 答对 ' + text, answerA.includes(text)])
        } else if (assertion.startsWith('runBVerified:')) {
          const text = assertion.slice('runBVerified:'.length)
          checks.push(['runB 答对 ' + text, answerB.includes(text)])
        } else if (assertion === 'runBNoImage') {
          const images = await ledger.loadImageEvidence(taskId, runB.id).catch(() => [])
          checks.push(['runB 未采集图像', images.length === 0])
          checks.push(['runB 说明无法核实', answerB.includes('不能确认') || /证据不足|无法核实/.test(reportB)])
        } else if (assertion === 'runANoImage') {
          const images = await ledger.loadImageEvidence(taskId, runA.id).catch(() => [])
          checks.push(['runA 未采集图像', images.length === 0])
        } else if (assertion === 'offlineRebuildBoth') {
          await writeRunReport(ledger, runA)
          await writeRunReport(ledger, runB)
          const rebuiltA = await ledger.loadReport(taskId, runA.id)
          const rebuiltB = await ledger.loadReport(taskId, runB.id)
          checks.push(['断网重建 A 保留 ' + scenario.before, assertText(answerA, rebuiltA, scenario.before)])
          checks.push(['断网重建 B 保留 ' + scenario.after, assertText(answerB, rebuiltB, scenario.after)])
        } else if (assertion === 'compareImagesChanged') {
          const [snapA, snapB] = await Promise.all([ledger.loadSnapshots(taskId, runA.id), ledger.loadSnapshots(taskId, runB.id)])
          const [imgA, imgB] = await Promise.all([
            ledger.loadImageEvidence(taskId, runA.id).catch(() => []),
            ledger.loadImageEvidence(taskId, runB.id).catch(() => []),
          ])
          const diff = diffRuns(snapA, snapB, imgA, imgB)
          checks.push(['compare 报告换图', (diff.images?.changed ?? []).length === 1])
        } else if (assertion === 'compareUncaptured') {
          const [snapA, snapB] = await Promise.all([ledger.loadSnapshots(taskId, runA.id), ledger.loadSnapshots(taskId, runB.id)])
          const [imgA, imgB] = await Promise.all([
            ledger.loadImageEvidence(taskId, runA.id).catch(() => []),
            ledger.loadImageEvidence(taskId, runB.id).catch(() => []),
          ])
          const diff = diffRuns(snapA, snapB, imgA, imgB)
          checks.push(['compare 报告未采集', (diff.images?.uncaptured ?? []).length === 1])
        }
      }
      note.push(`imageCalls=${imageCalls}`)
      return { scenario, checks, note }
    }

    // 单次运行场景
    pageMap.set(pageUrl, scenario.page)
    for (const [path, bytes] of scenario.images ?? []) {
      imageMap.set('http://site.example' + path, bytes)
      if (path.endsWith('.png') && !scenario.visionFails && scenario.answer) {
        const observation = scenario.observationOf
          ? scenario.observationOf(scenario.answer)
          : `海报显示报名截止日期是 ${scenario.answer}。`
        visionAnswers.push({ sha256: sha(bytes), observation })
      }
      if (path.startsWith('https://')) {
        imageMap.set(path, bytes)
        if (scenario.answer && !scenario.visionFails) {
          const observation = scenario.observationOf
            ? scenario.observationOf(scenario.answer)
            : `海报显示报名截止日期是 ${scenario.answer}。`
          visionAnswers.push({ sha256: sha(bytes), observation })
        }
      }
    }
    if (scenario.visionFails) {
      vision.observe = async () => ({ text: '', model: 'mock-vision', error: '视觉响应缺少内容' })
    }
    const run = await runResearch({
      id: taskId, question: scenario.type === 'text-only' && scenario.id === 'pt2'
        ? '本季度出货多少万台？只回答数字。'
        : scenario.id === 'conflict1'
          ? '报名截止日期是哪一天？正文与海报都要核对。'
          : '海报或正文中的答案是什么？只回答关键数字或日期。',
      sourceUrl: pageUrl, searchLimit: 0, readLimit: 3,
    }, options)
    const answer = await ledger.loadAnswer(taskId, run.id).catch(() => '')
    const report = await ledger.loadReport(taskId, run.id).catch(() => '')
    const checks = []
    for (const assertion of scenario.asserts) {
      if (assertion.startsWith('answered:')) {
        const text = assertion.slice('answered:'.length)
        checks.push(['答对 ' + text, answer.includes(text)])
      } else if (assertion === 'notAnswered') {
        checks.push(['未编造具体答案', !/\d{4}-\d{2}-\d{2}/.test(answer) || answer.includes('不能确认')])
      } else if (assertion.startsWith('evidence:')) {
        const count = Number(assertion.slice('evidence:'.length))
        const images = await ledger.loadImageEvidence(taskId, run.id).catch(() => [])
        checks.push(['证据数量 ' + count, images.length === count])
      } else if (assertion === 'imageCited') {
        const claims = await ledger.loadClaims(taskId, run.id)
        checks.push(['简报引用了图像证据', claims.some(claim => claim.citations.some(citation => citation.kind === 'image'))])
      } else if (assertion === 'verifiedOffline') {
        await writeRunReport(ledger, run)
        const rebuilt = await ledger.loadReport(taskId, run.id)
        checks.push(['断网重建保留答案', rebuilt.includes(scenario.answer ?? '')])
      } else if (assertion.startsWith('visionCalls:')) {
        const expected = assertion.slice('visionCalls:'.length)
        const actual = run.imageCalls ?? 0
        if (expected.includes('>=')) checks.push(['视觉调用 ≥' + expected.slice(2), actual >= Number(expected.slice(2))])
        else checks.push(['视觉调用 =' + expected, actual === Number(expected)])
      } else if (assertion === 'insufficientClaim' || assertion === 'insufficientClaimTextOnly') {
        const claims = await ledger.loadClaims(taskId, run.id)
        checks.push(['记录证据不足', claims.some(claim => claim.basis === 'deficient')])
      } else if (assertion === 'visionFailedAndNoticed') {
        const images = await ledger.loadImageEvidence(taskId, run.id).catch(() => [])
        checks.push(['证据标记识别失败', images.some(image => image.visionStatus === 'failed')])
        checks.push(['简报标注识别失败', /识别失败/.test(report)])
      } else if (assertion.startsWith('conflictListed:')) {
        const [text, imageText] = assertion.slice('conflictListed:'.length).split(':')
        checks.push(['并列两个来源', report.includes(text) && report.includes(imageText)])
      }
    }
    note.push(`imageCalls=${run.imageCalls ?? 0}`)
    return { scenario, checks, note }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const selected = only ? scenarios.filter(scenario => only.has(scenario.id)) : scenarios
for (const scenario of selected) {
  const { checks, note } = await checkScenario(scenario)
  const failed = checks.filter(([, ok]) => !ok).map(([name]) => name)
  const passed = checks.length - failed.length
  results.push({ id: scenario.id, type: scenario.type, passed, failed, checks, note })
  console.log(`${failed.length === 0 ? 'PASS' : 'FAIL'} ${scenario.id} ${passed}/${checks.length}${failed.length ? ' 失败：' + failed.join('；') : ''}`)
}

// ---------- 汇总 ----------
// 12 道有明确图像答案的题 = 网页原图 8 道 + 换图 4 场景各取有图的一次运行（swap1-3 的 runA、swap4 的 runB）
const answeredOk = results.flatMap(row => row.checks.filter(([name, ok]) => ok && (
  (row.type === 'web-image' && name.startsWith('答对')) ||
  (row.type === 'same-url-swap' && (name.startsWith('runA 答对') || (row.id === 'swap4' && name.startsWith('runB 答对')))))))
const answeredNeeded = 12
const answeredOkCount = answeredOk.length
const swapRows = results.filter(row => row.type === 'same-url-swap')
const swapOk = swapRows.filter(row => row.failed.length === 0).length
const textRows = results.filter(row => row.type === 'text-only')
const textZeroVision = textRows.filter(row => row.checks.some(([name, ok]) => ok && name.startsWith('视觉调用'))).length

const summary = {
  total: results.length,
  allPassed: results.filter(row => row.failed.length === 0).length,
  imageAnswers: { ok: answeredOkCount, needed: answeredNeeded },
  swapScenarios: { ok: swapOk, total: swapRows.length },
  textScenarios: { zeroVision: textZeroVision, total: textRows.length },
}
console.log('')
console.log(`图像答案题 ${answeredOkCount}/${answeredNeeded}（要求 ≥11/12）；换图场景 ${swapOk}/${swapRows.length}（要求 4/4）；纯文本视觉为零 ${textZeroVision}/${textRows.length}（要求 3/3）`)

const out = join(repo, 'evals', 'results', 'visual-fixed.json')
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, JSON.stringify({ summary, results }, null, 2) + '\n')

const md = ['# 原图取证固定场景评测（18 例，离线确定性）', '',
  '> 运行：`node evals/visual-fixed/run.mjs`；结果数据：`evals/results/visual-fixed.json`', '',
  '## 汇总', '',
  `- 场景总数 ${summary.total}，全部断言通过 ${summary.allPassed} 个场景`,
  `- 图像答案题 ${answeredOkCount}/${answeredNeeded}（要求 ≥ 11/12）`,
  `- 同址换图场景 ${swapOk}/${swapRows.length}（要求 4/4）`,
  `- 纯文本场景视觉调用为零 ${textZeroVision}/${textRows.length}（要求 3/3）`, '',
  '## 逐场景', '',
  '| 场景 | 类型 | 断言 | 结果 | 说明 |',
  '| --- | --- | ---: | --- | --- |']
for (const row of results) {
  const failed = row.failed.length ? row.failed.join('；') : '—'
  md.push(`| ${row.id} | ${row.type} | ${row.passed}/${row.checks.length} | ${row.failed.length ? 'FAIL' : 'PASS'} | ${failed} ${row.note.join(' ')} |`)
}
md.push('', '## 发布标准对照（方案 §5）', '',
  '- 网页原图 8 例、同址换图 4 例、模糊或冲突 3 例、纯文本回归 3 例 → 本固定场景集 18 例（动态页面/局部截图 6 例在阶段三确认前不实现，见 phase3 评估）。',
  '- 12 道有明确图像答案的题至少答对 11 道、换图 4 道全部通过、纯文本视觉调用为零——以上汇总即验收口径。')
writeFileSync(join(repo, 'docs', 'research', 'visual-fixed-results.md'), md.join('\n') + '\n')
console.log('结果：' + out)
console.log('汇总：' + join(repo, 'docs', 'research', 'visual-fixed-results.md'))
if (answeredOkCount < 11 || swapOk < swapRows.length || textZeroVision < textRows.length || results.some(row => row.failed.length)) {
  process.exitCode = 1
}