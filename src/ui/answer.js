export const snippetMarker = '仅据搜索摘要'
const snippetMarkerPattern = /[（(]\s*仅据搜索摘要\s*[）)]/
const snippetLabelSuffix = new RegExp(`(?:[ \\t]*${snippetMarkerPattern.source})+[ \\t]*$`)
const snippetSuffix = new RegExp(`^(?:[ \\t]*${snippetMarkerPattern.source})+`)
export const bareCitationUrl = new RegExp(`https?://(?:(?!${snippetMarkerPattern.source})[^\\s<>\`，。；！、）】])+`)

export function snippetMarkerLengthAt(text, end) {
  return snippetSuffix.exec(text.slice(end))?.[0].length ?? 0
}

export function splitBareCitation(value) {
  let extraClosing = (value.match(/\)/g)?.length ?? 0) - (value.match(/\(/g)?.length ?? 0)
  let end = value.length
  while (end > 0 && /[).,;!?]/.test(value[end - 1])) {
    if (value[end - 1] === ')') {
      if (extraClosing <= 0) break
      extraClosing--
    }
    end--
  }
  return [value.slice(0, end), value.slice(end)]
}

export function safeHttpUrl(value) {
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

export function resolveCitation(value, label, citations) {
  const safe = safeHttpUrl(value)
  if (!safe) return { label: label || value }
  const url = new URL(safe)
  const citesPage = /^#page=/i.test(url.hash)
  const requestedPage = /^#page=([1-9]\d*)$/i.exec(url.hash)?.[1]
  const labelledPages = [...(label ?? '').matchAll(/第\s*(\d+)\s*页/g)].map(match => Number(match[1]))
  url.hash = ''
  const source = citations.find(citation => citation.url === url.href || citation.aliases?.includes(url.href))
  const page = requestedPage ? Number(requestedPage) : labelledPages[0]
  const title = label?.replace(snippetLabelSuffix, '') || url.hostname.replace(/^www\./, '') + (page ? ` · 第 ${page} 页` : '')
  if (!source) return { label: title, note: '出处未核实' }
  if ((citesPage && !requestedPage) || (page && !source.pages?.includes(page)) ||
    (requestedPage && labelledPages.length > 0 && labelledPages[0] !== page) ||
    labelledPages.some(number => !source.pages?.includes(number))) {
    return { label: title, note: '页码未核实' }
  }
  if (source.status === 'error') return { label: title, note: '读取失败' }
  if (source.status === 'snippet') return { label: title, href: url.href, note: '仅摘要' }
  const target = source.url === url.href ? safe : source.url
  const href = page ? `${source.url}#page=${page}` : target
  return source.earlier ? { label: title, href, note: '此前已读' } : { label: title, href }
}

// A length cut can leave a half-written link or URL at the very end; never turn it into a citation.
export function splitTruncatedTail(text) {
  const trimmed = text.trimEnd()
  const match = /\[([^\]\n]*)(?:\]\([^)\s]*)?$|<?https?:\/\/[^\s<>]*$/.exec(trimmed)
  if (!match) return { body: trimmed, tail: '…' }
  return { body: trimmed.slice(0, match.index), tail: `${match[1] ?? ''}…` }
}

function node(tag, text) {
  const item = document.createElement(tag)
  if (text !== undefined) item.textContent = text
  return item
}

const inlineTokens = new RegExp([
  /`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|<(https?:\/\/[^\s<>]+)>/.source,
  `(${bareCitationUrl.source})`,
  /\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/.source,
].join('|'), 'g')

function inline(parent, text, citations) {
  let offset = 0
  for (const match of text.matchAll(inlineTokens)) {
    const [token, code, label, link, bracketed, bare, bold, italic] = match
    parent.append(text.slice(offset, match.index))
    offset = match.index + token.length
    if (code) parent.append(node('code', code))
    else if (bold || italic) inline(parent.appendChild(node(bold ? 'strong' : 'em')), bold || italic, citations)
    else {
      const [value, tail] = bare ? splitBareCitation(bare) : [link ?? bracketed, '']
      const citation = resolveCitation(value, label, citations)
      const note = citation.note === '仅摘要' ? snippetMarker : citation.note
      offset += snippetMarkerLengthAt(text, offset)
      const item = node(citation.href ? 'a' : 'span', note ? `${citation.label}（${note}）` : citation.label)
      item.className = citation.href ? 'answer-citation' : 'answer-unverified'
      item.title = value
      if (citation.href) {
        item.href = citation.href
        item.target = '_blank'
        item.rel = 'noopener noreferrer'
      }
      parent.append(item, tail)
    }
  }
  parent.append(text.slice(offset))
}

const listItem = /^\s*(-|\+|\*|\d+\.)\s+(.+)$/
const heading = /^(#{1,6})\s+(.+)$/
const fence = /^\s*```/

function cells(line) {
  return line?.includes('|')
    ? line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.replaceAll('\\|', '|').trim())
    : []
}

function tableHeader(lines, index) {
  const header = cells(lines[index])
  const separator = cells(lines[index + 1])
  return header.length && separator.length === header.length && separator.every(cell => /^:?-{3,}:?$/.test(cell)) ? header : null
}

export function renderAnswer(parent, text, citations = [], { truncated = false } = {}) {
  const cut = truncated ? splitTruncatedTail(text) : null
  renderBlocks(parent, cut ? cut.body : text, citations)
  if (!cut) return
  const last = /\n\s*\n\s*$/.test(cut.body) ? null : parent.lastElementChild
  let holder
  if (last?.tagName === 'P') holder = last
  else if ((last?.tagName === 'UL' || last?.tagName === 'OL') && last.lastElementChild) holder = last.lastElementChild
  else holder = parent.appendChild(node('p'))
  holder.append(cut.tail)
  const notice = parent.appendChild(node('p', '回答未写完：模型输出达到长度上限，末尾内容缺失。可以发送「继续」让助手接着写。'))
  notice.className = 'answer-truncated'
  notice.setAttribute('role', 'note')
}

function renderBlocks(parent, text, citations) {
  const lines = text.split(/\r?\n/)
  let index = 0
  const write = (item, content) => inline(item, content, citations)
  while (index < lines.length) {
    const line = lines[index++]
    if (!line.trim()) continue
    const title = heading.exec(line)
    const item = listItem.exec(line)
    const header = tableHeader(lines, index - 1)
    if (fence.test(line)) {
      const code = []
      while (index < lines.length && !fence.test(lines[index])) code.push(lines[index++])
      if (index < lines.length) index++
      parent.appendChild(node('pre')).append(node('code', code.join('\n')))
    } else if (title) {
      write(parent.appendChild(node(title[1].length < 3 ? 'h3' : 'h4')), title[2])
    } else if (item) {
      const ordered = /^\d/.test(item[1])
      const list = parent.appendChild(node(ordered ? 'ol' : 'ul'))
      if (ordered) list.start = Number.parseInt(item[1], 10)
      write(list.appendChild(node('li')), item[2])
      while (index < lines.length) {
        const next = listItem.exec(lines[index])
        if (!next || /^\d/.test(next[1]) !== ordered) break
        index++
        write(list.appendChild(node('li')), next[2])
      }
    } else if (header) {
      index++
      const frame = parent.appendChild(node('div'))
      frame.className = 'answer-table'
      frame.tabIndex = 0
      frame.setAttribute('role', 'region')
      frame.setAttribute('aria-label', '回答中的表格')
      const table = frame.appendChild(node('table'))
      const labels = table.createTHead().insertRow()
      for (const label of header) {
        const cell = labels.appendChild(node('th'))
        cell.scope = 'col'
        write(cell, label)
      }
      const body = table.createTBody()
      while (cells(lines[index]).length === header.length) {
        const row = body.insertRow()
        for (const cell of cells(lines[index++])) write(row.insertCell(), cell)
      }
    } else {
      const paragraph = [line]
      while (index < lines.length && lines[index].trim() && !heading.test(lines[index]) &&
        !listItem.test(lines[index]) && !fence.test(lines[index]) && !tableHeader(lines, index)) paragraph.push(lines[index++])
      write(parent.appendChild(node('p')), paragraph.join('\n'))
    }
  }
}
