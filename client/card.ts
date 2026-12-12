import type { ClaimText, Source, Status } from './events.js'

export type Check = { status: Status; explanation: string; sources: Source[] }
const labels: Record<Status, string> = {
  supported: '✓ Supported', contradicted: '✕ Contradicted', unclear: '? Unclear', unavailable: 'Couldn’t check'
}

function statement({ excerpt, followUp, interpretation }: ClaimText) {
  const quote = document.createElement('blockquote')
  quote.dir = 'auto'
  quote.textContent = '“' + excerpt + '”'
  const meaning = followUp ?? interpretation
  if (!meaning) return quote

  // Only the new words are a quotation. The complete assertion is a paraphrase.
  const group = document.createElement('div')
  group.className = 'follow-up'
  const label = document.createElement('span')
  label.textContent = followUp ? 'Follow-up' : 'In context'
  const claim = document.createElement('p')
  claim.dir = 'auto'
  claim.textContent = meaning
  group.append(label, claim, quote)
  return group
}

export function claimCard(text: ClaimText, atMs: number, saved = false) {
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
  const body = statement(text)
  item.append(head, body)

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
    summary.append(head, body, brief, names)
    details.append(summary, full)
    item.append(details)
  }

  return { item, verdict, finish, excerpt: text.excerpt, followUp: text.followUp, interpretation: text.interpretation }
}
