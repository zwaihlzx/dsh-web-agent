import { accountChanges, crawlRequest } from '/local-api.js'
import { safeHttpUrl } from './answer.js'
import { partitionCrawlPages, unfinishedLabel } from './crawl-pages.js'

const form = document.querySelector('#crawl-form')
const submit = form.querySelector('button')
const tasks = document.querySelector('#crawl-tasks')
const status = document.querySelector('#crawl-status')
const error = document.querySelector('#crawl-error')
const pages = document.querySelector('#crawl-pages')
const download = document.querySelector('#crawl-download')
const query = document.querySelector('#crawl-query')
const stop = document.querySelector('#crawl-stop')
const resume = document.querySelector('#crawl-resume')
const states = { running: '抓取中', stopped: '已停止，可继续', completed: '完成', max_pages: '达到页数上限', timeout: '达到时限' }
const reasons = {
  navigation_page: '导航或列表页', duplicate: '链接重复或已跳转', out_of_scope: '超出范围',
  unsupported_type: '不是 HTML 或纯文本',
  robots_disallow: '网站抓取规则禁止', site_rules_unavailable: '无法读取网站抓取规则',
  js_required: '需要 JavaScript', address_blocked: '地址不在公开范围',
}
let selected = ''
let signature = ''
let updating = false
let acting = false
let stream = null
let streamId = ''
let pollTimer = null
let unfetchedDetails = null

// Running tasks stream their progress; everything else falls back to a slow poll.
function followTask(id, running) {
  const want = running ? id : ''
  if (want === streamId) return
  if (stream) {
    stream.abort()
    stream = null
    streamId = ''
  }
  if (!want) return
  const controller = new AbortController()
  stream = controller
  streamId = want
  const source = fetch(`/api/crawls/${encodeURIComponent(want)}/events`, { signal: controller.signal, headers: { Accept: 'application/x-ndjson' } })
  void source.then(async (response) => {
    if (!response.ok || !response.body) return
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let pending = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      pending += decoder.decode(value, { stream: true })
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        let event
        try { event = JSON.parse(line) } catch { continue }
        if (event.type === 'error' && typeof event.error === 'string') showError(new Error(event.error))
        // Any live event means the task moved: re-read the full state at the next tick.
        refresh()
      }
    }
  }).catch(() => {})
}

function schedulePoll(running) {
  // Slow poll keeps the task list fresh; live tasks are driven by their event stream.
  const interval = running ? 20000 : 5000
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = setInterval(refresh, interval)
}

function element(tag, text) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function link(text, url) {
  const href = safeHttpUrl(url)
  if (!href) return element('span', text)
  const anchor = element('a', text)
  anchor.href = href
  anchor.target = '_blank'
  anchor.rel = 'noopener noreferrer'
  return anchor
}

function showError(cause) {
  error.textContent = cause instanceof Error ? cause.message : '任务操作失败'
  error.hidden = false
}

function fetchedDetails(record, open) {
  const details = element('details')
  details.dataset.url = record.url
  details.open = open
  details.append(element('summary', `已抓取 · ${record.content?.title || record.url}`), link('打开原网页', record.url))
  const { section, publishedAt, text, tables, attachments } = record.content
  if (section || publishedAt) details.append(element('p', [section, publishedAt?.slice(0, 10)].filter(Boolean).join(' · ')))
  if (record.foundFrom) details.append(element('br'), link('发现此页的列表', record.foundFrom))
  details.append(element('pre', text))
  if (tables.length) {
    const table = element('table')
    table.append(element('caption', '提取的表格'))
    for (const cells of tables) table.insertRow().append(...cells.map(cell => element('td', cell)))
    details.append(table)
  }
  for (const url of attachments) details.append(link('附件 · ' + url, url), element('br'))
  return details
}

function createUnfetchedDetails() {
  const block = element('details')
  block.dataset.unfetched = ''
  const summary = element('summary')
  const body = element('div')
  const rows = element('div')
  const more = element('button', '显示更多')
  more.className = 'new-session-button'
  more.type = 'button'
  body.append(rows, more)
  block.append(summary)
  let records = []

  function appendBatch() {
    const offset = rows.childElementCount
    const batch = records.slice(offset, offset + 50).map(record => {
      const row = element('div')
      row.className = 'crawl-unfetched-item'
      row.append(element('span', `${unfinishedLabel(record)} · `), link(record.url, record.url))
      row.append(element('p', reasons[record.reason] ?? record.reason ?? record.error ?? record.code ?? '未知原因'))
      return row
    })
    rows.append(...batch)
    more.hidden = rows.childElementCount >= records.length
    return batch[0]
  }

  more.addEventListener('click', () => appendBatch()?.querySelector('a')?.focus())
  block.addEventListener('toggle', () => {
    if (!block.open) {
      body.remove()
      return
    }
    if (!rows.childElementCount) appendBatch()
    block.append(body)
  })

  return {
    block,
    update(nextRecords) {
      // Page results are append-only. Keep already rendered rows when the task refreshes.
      records = nextRecords
      summary.textContent = `未抓取的页面（${records.length}）`
      more.hidden = rows.childElementCount >= records.length
    },
  }
}

function renderPages(records) {
  // Expanded state survives a refresh of the same task only; switching tasks starts collapsed.
  const sameTask = pages.dataset.task === selected
  const expanded = sameTask
    ? new Set([...pages.querySelectorAll('details[data-url][open]')].map(item => item.dataset.url))
    : new Set()
  const { fetched, unfinished } = partitionCrawlPages(records)
  if (!sameTask || !unfinished.length) unfetchedDetails = null
  const entries = []
  if (!fetched.length) {
    const empty = element('p', '本次没有成功抓取的页面')
    empty.className = 'crawl-empty'
    entries.push(empty)
  }
  for (const record of fetched) entries.push(fetchedDetails(record, expanded.has(record.url)))
  if (unfinished.length) {
    unfetchedDetails ??= createUnfetchedDetails()
    unfetchedDetails.update(unfinished)
    entries.push(unfetchedDetails.block)
  }
  pages.dataset.task = selected
  pages.replaceChildren(...entries)
}

async function refresh() {
  if (updating) return
  updating = true
  try {
    const list = await crawlRequest()
    const ids = list.map(task => task.id).join(',')
    if (tasks.dataset.ids !== ids) {
      tasks.dataset.ids = ids
      tasks.replaceChildren(...(list.length ? list.map((task) => {
        const option = element('option', task.entry)
        option.value = task.id
        return option
      }) : [element('option', '暂无任务')]))
    }
    if (!list.some(task => task.id === selected)) selected = list[0]?.id ?? ''
    tasks.value = selected
    const task = list.find(item => item.id === selected)
    if (task?.error) showError(new Error(task.error))
    const busy = list.some(item => item.status === 'running')
    submit.disabled = acting || busy
    resume.disabled = acting || busy
    stop.hidden = task?.status !== 'running'
    stop.disabled = acting
    resume.hidden = task?.status !== 'stopped'
    query.hidden = !task
    download.hidden = !task
    if (!task) {
      status.textContent = '暂无抓取任务'
      pages.replaceChildren()
      delete pages.dataset.task
      unfetchedDetails = null
      signature = ''
      return
    }
    const { discovered, fetched, skipped, failed } = task.counts
    status.textContent = `${states[task.status] ?? task.status} · 已发现 ${discovered} · 已抓 ${fetched} · 跳过 ${skipped} · 失败 ${failed}`
    followTask(task.id, task.status === 'running')
    schedulePoll(list.some(item => item.status === 'running'))
    query.textContent = `在研究会话中输入「查询抓取任务 ${task.id}」`
    download.href = `/api/crawls/${encodeURIComponent(task.id)}/report`
    const key = `${task.id}:${fetched}:${skipped}:${failed}`
    if (signature !== key) {
      const view = await crawlRequest('/' + encodeURIComponent(task.id))
      if (selected === task.id) {
        renderPages(view.pages)
        signature = key
      }
    }
  } catch (cause) {
    showError(cause)
  } finally {
    updating = false
  }
}

async function runAction(action, control) {
  if (acting) return
  acting = true
  control.disabled = true
  error.hidden = true
  try {
    const result = await action()
    selected = result.id
  } catch (cause) {
    showError(cause)
  } finally {
    acting = false
    control.disabled = false
    await refresh()
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault()
  const data = new FormData(form)
  runAction(() => crawlRequest('', 'POST', {
    entry: data.get('entry'), section: data.get('section'), maxPages: Number(data.get('maxPages')), browser: data.has('browser'),
  }), submit)
})
tasks.addEventListener('change', () => {
  selected = tasks.value
  refresh()
})
stop.addEventListener('click', () => runAction(() => crawlRequest(`/${encodeURIComponent(selected)}/stop`, 'POST'), stop))
resume.addEventListener('click', () => runAction(() => crawlRequest(`/${encodeURIComponent(selected)}/resume`, 'POST'), resume))
accountChanges.addEventListener('message', () => window.location.reload())
window.addEventListener('pageshow', (event) => { if (event.persisted) window.location.reload() })
refresh()
