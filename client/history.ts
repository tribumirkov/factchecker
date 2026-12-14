import { claimCard } from './card.js'
import type { HistoryItem } from './local-history.js'
import { recapFromChecks } from './recap.js'

const outcomes = ['supported', 'contradicted', 'unclear'] as const
export type HistoryActions = {
  summarize: (latest: HistoryItem) => Promise<string>
  rename: (listening: string, name: string) => Promise<void>
}

export function speechOrder(a: HistoryItem, b: HistoryItem) {
  return a.heard - b.heard || a.position - b.position
}

function setupName(row: HTMLElement, latest: HistoryItem, name: string, rename: HistoryActions['rename']) {
  const title = row.querySelector<HTMLElement>('.session-name')!
  const edit = row.querySelector<HTMLButtonElement>('.edit-name')!
  const date = row.querySelector('time')!
  title.textContent = title.title = name
  title.id = 'name-' + latest.id
  date.id = 'date-' + latest.id
  edit.setAttribute('aria-describedby', title.id + ' ' + date.id)
  const form = row.querySelector('form')!
  const input = form.querySelector('input')!
  const save = form.querySelector<HTMLButtonElement>('[type=submit]')!
  const cancel = form.querySelector<HTMLButtonElement>('[type=button]')!
  const error = form.querySelector<HTMLElement>('[role=alert]')!
  input.setAttribute('aria-describedby', date.id)
  edit.onclick = () => {
    input.value = title.textContent || date.textContent
    edit.hidden = true
    form.hidden = false
    input.focus({ preventScroll: true })
    input.select()
  }
  function close() {
    error.hidden = true
    form.hidden = true
    edit.hidden = false
    edit.focus({ preventScroll: true })
  }
  cancel.onclick = close
  form.onkeydown = event => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault()
      if (!save.disabled) close()
    }
  }
  form.onsubmit = async event => {
    event.preventDefault()
    if (save.disabled) return
    const newName = input.value.trim()
    if (newName === (title.textContent || date.textContent)) return close()
    error.hidden = true
    input.readOnly = save.disabled = cancel.disabled = true
    try {
      await rename(latest.listening, newName)
      title.textContent = title.title = newName
      close()
    } catch {
      error.hidden = false
      input.focus({ preventScroll: true })
    } finally {
      input.readOnly = save.disabled = cancel.disabled = false
    }
  }
}

function sessionRow(listening: string, checks: HistoryItem[], observer: IntersectionObserver, actions: HistoryActions) {
  checks.sort(speechOrder)
  const template = document.querySelector<HTMLTemplateElement>('#history-entry')!
  const row = template.content.firstElementChild!.cloneNode(true) as HTMLLIElement
  const session = row.querySelector('details')!
  const date = row.querySelector('time')!
  date.dateTime = listening.split('/')[0]
  date.textContent = new Date(date.dateTime).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  const latest = checks.reduce((a, b) => a.id > b.id ? a : b)
  setupName(row, latest, checks.find(check => check.sessionName)?.sessionName || '', actions.rename)
  const summary = row.querySelector('.session-summary')!
  const cached = latest.summary?.trim()
  summary.textContent = cached || recapFromChecks(checks)
  if (!cached || latest.retrySummary) {
    summary.addEventListener('summarize', async () => {
      try {
        summary.textContent = await actions.summarize(latest)
      } catch { /* Keep the findings already shown, even if the request fails. */ }
    }, { once: true })
    observer.observe(summary)
  }
  const totals = row.querySelector('.session-totals')!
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
  session.addEventListener('toggle', () => {
    if (!session.open || session.childElementCount > 1) return
    const list = document.createElement('ol')
    for (const check of checks.reverse()) {
      const card = claimCard(check, check.heard, true)
      card.finish(check)
      list.append(card.item)
    }
    session.append(list)
  })
  return row
}

export function appendSessions(
  saved: HTMLElement, items: HistoryItem[], observer: IntersectionObserver, actions: HistoryActions
) {
  const sessions = new Map<string, HistoryItem[]>()
  for (const item of items) {
    const checks = sessions.get(item.listening)
    if (checks) checks.push(item)
    else sessions.set(item.listening, [item])
  }
  for (const [listening, checks] of sessions) saved.append(sessionRow(listening, checks, observer, actions))
}
