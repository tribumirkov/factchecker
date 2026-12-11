import type { Source, Status } from './events.js'

export type Check = { status: Status; explanation: string; sources: Source[] }
const labels: Record<Status, string> = {
  supported: '✓ Supported', contradicted: '✕ Contradicted', unclear: '? Unclear', unavailable: 'Couldn’t check'
}

export function claimCard(excerpt: string, atMs: number, saved = false) {
  const item = document.createElement('li')
  item.className = 'card'
  const head = document.createElement('div')
  head.className = 'card-top'
  const verdict = document.createElement('span')
  verdict.className = 'verdict'
  verdict.setAttribute('aria-live', 'polite')
  const spinner = document.createElement('span')
  spinner.className = 'spinner'
  spinner.setAttribute('aria-hidden', 'true')
  verdict.append(spinner, 'Checking…')
  const time = document.createElement('time')
  if (saved) {
    const heard = new Date(atMs)
    time.dateTime = heard.toISOString()
    time.textContent = heard.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  } else {
    const seconds = Math.floor(atMs / 1000)
    time.dateTime = `PT${seconds}S`
    time.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  }
  head.append(verdict, time)
  const quote = document.createElement('blockquote')
  quote.dir = 'auto'
  quote.textContent = '“' + excerpt + '”'
  item.append(head, quote)

  function finish({ status, explanation, sources }: Check) {
    verdict.dataset.status = status
    verdict.textContent = labels[status]
    const full = document.createElement('p')
    full.className = 'explanation'
    full.dir = 'auto'
    const hosts = new Set<string>()
    let offset = 0
    for (const source of sources) {
      let target: URL
      try { target = new URL(source.url) } catch { continue }
      if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) continue
      hosts.add(target.hostname.replace(/^www\./, ''))
      const link = document.createElement('a')
      link.href = target.href
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.className = 'source'
      link.textContent = source.title
      full.append(explanation.slice(offset, source.offset), link)
      offset = source.offset
    }
    full.append(explanation.slice(offset))
    if (!hosts.size) {
      item.append(full)
      return
    }

    const details = document.createElement('details')
    const summary = document.createElement('summary')
    const brief = document.createElement('p')
    brief.className = 'explanation brief'
    brief.dir = 'auto'
    brief.textContent = explanation
    const names = document.createElement('span')
    names.className = 'domains'
    names.textContent = [...hosts].join(' · ')
    summary.append(head, quote, brief, names)
    details.append(summary, full)
    item.append(details)
  }

  return { item, verdict, finish }
}
