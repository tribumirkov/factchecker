import { claimCard } from './card.js'
import type { HistoryItem } from './local-history.js'

const outcomes = ['supported', 'contradicted', 'unclear'] as const
type Summarize = (latest: HistoryItem) => Promise<string>

export function speechOrder(a: HistoryItem, b: HistoryItem) {
  return a.heard - b.heard || a.position - b.position
}

function sessionRow(listening: string, checks: HistoryItem[], observer: IntersectionObserver, summarize: Summarize) {
  // Reverse only the display. Session recaps still use the original speech order.
  checks.sort((a, b) => speechOrder(b, a))
  const row = document.createElement('li')
  const session = document.createElement('details')
  session.className = 'history-session'
  const heading = document.createElement('summary')
  const date = document.createElement('time')
  date.dateTime = listening.split('/')[0]
  date.textContent = new Date(date.dateTime).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  const summary = document.createElement('p')
  summary.className = 'session-summary'
  summary.dir = 'auto'
  const latest = checks.reduce((a, b) => a.id > b.id ? a : b)
  summary.textContent = latest.summary || 'Summarizing…'
  if (!latest.summary) {
    summary.addEventListener('summarize', async () => {
      try {
        summary.textContent = await summarize(latest)
      } catch {
        summary.textContent = 'Summary unavailable. Expand to read the checks.'
      }
    }, { once: true })
    observer.observe(summary)
  }
  const totals = document.createElement('span')
  totals.className = 'session-totals'
  totals.textContent = checks.length === 1 ? '1 check' : checks.length + ' checks'
  for (const status of outcomes) {
    const count = checks.filter(check => check.status === status).length
    if (!count) continue
    const label = document.createElement('span')
    label.className = 'verdict'
    label.dataset.status = status
    label.textContent = count + ' ' + status
    totals.append(label)
  }
  heading.append(date, summary, totals)
  session.append(heading)
  session.addEventListener('toggle', () => {
    if (!session.open || session.childElementCount > 1) return
    const list = document.createElement('ol')
    for (const check of checks) {
      const card = claimCard(check, check.heard, true)
      card.finish(check)
      list.append(card.item)
    }
    session.append(list)
  })
  row.append(session)
  return row
}

export function appendSessions(
  saved: HTMLElement, items: HistoryItem[], observer: IntersectionObserver, summarize: Summarize
) {
  const sessions = new Map<string, HistoryItem[]>()
  for (const item of items) {
    const checks = sessions.get(item.listening)
    if (checks) checks.push(item)
    else sessions.set(item.listening, [item])
  }
  for (const [listening, checks] of sessions) saved.append(sessionRow(listening, checks, observer, summarize))
}
