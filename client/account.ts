import { appendSessions, speechOrder, type HistoryActions } from './history.js'
import { recapFromChecks } from './recap.js'
import {
  localHistoryPage, localSessionChecks, renameLocalSession, saveLocalSummary, type HistoryPage, type HistoryItem
} from './local-history.js'

export function byId<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T
}

type Config = { live: boolean; accounts: boolean; signedIn: boolean; trialModel?: string }

async function request(path: string, method: string, body?: object) {
  return fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  })
}

export async function setupAccount(say: (text: string) => void, reset: () => void) {
  const response = await request('/config', 'GET')
  if (!response.ok) throw new Error('Settings unavailable')
  const config: Config = await response.json()
  if (!config.accounts) {
    setupHistory(localHistoryPage, {
      summarize: latest => summarizeLocalSession(latest.listening, latest.id),
      rename: renameLocalSession
    })
    return config
  }
  const channel = 'BroadcastChannel' in window ? new BroadcastChannel('factchecker') : null
  const reload = () => {
    reset()
    byId('saved').replaceChildren()
    location.replace('/')
  }
  if (channel) channel.onmessage = reload
  const changed = () => {
    channel?.postMessage('changed')
    reload()
  }

  if (!config.signedIn) {
    if (new URLSearchParams(location.search).has('signin')) {
      say('Google sign-in didn’t finish. Please try again.')
      history.replaceState(null, '', '/')
    }
    return config
  }

  byId('logout').onclick = async () => {
    try {
      const result = await request('/auth/logout', 'POST')
      if (result.ok || result.status === 401) return changed()
    } catch { /* Keep the retry control visible. */ }
    say('Couldn’t log out. Check your connection and try again.')
  }
  setupHistory(async (before, clear) => {
    const cursor = before && !clear ? '?before=' + encodeURIComponent(before) : ''
    const response = await request('/history' + cursor, clear ? 'DELETE' : 'GET')
    if (response.status === 401) reload()
    if (!response.ok) throw new Error('History unavailable')
    return clear ? { items: [], next: null } : response.json()
  }, {
    summarize,
    async rename(listening, name) {
      const response = await request('/history', 'PATCH', { listening, name })
      if (response.status === 401) reload()
      if (!response.ok) throw new Error('Could not rename session')
    }
  })
  return config
}

const pending = new Map<number, Promise<string>>()

async function generate(latest: HistoryItem, checks?: HistoryItem[], background = false) {
  const input = checks ? {
    checks: checks.sort(speechOrder).map(({ excerpt, followUp, interpretation, status, explanation }) => ({
      excerpt: (followUp ?? interpretation ?? excerpt).slice(0, 700), status, explanation: explanation.slice(0, 500)
    }))
  } : { listening: latest.listening, id: latest.id }
  let summary: string
  let retry = false
  try {
    const response = await request('/history/summary', 'POST', input)
    if (!response.ok) throw new Error('Recap request failed')
    const data = await response.json()
    if (typeof data.summary !== 'string' || !data.summary.trim()) throw new Error('Missing recap')
    summary = data.summary.trim()
  } catch (error) {
    if (!checks) throw error
    summary = latest.summary?.trim() || recapFromChecks(checks)
    retry = background
  }
  if (checks) await saveLocalSummary(latest.id, summary, retry)
  return summary
}

function summarize(latest: HistoryItem, checks?: HistoryItem[], background = false) {
  const job = pending.get(latest.id) ?? generate(latest, checks, background).finally(() => pending.delete(latest.id))
  pending.set(latest.id, job)
  return job
}

export async function summarizeLocalSession(listening: string, expectedId?: number) {
  const checks = await localSessionChecks(listening)
  // The session index returns equal keys in insertion order, even when research finishes out of order.
  const latest = checks.at(-1)
  if (!latest || (expectedId !== undefined && latest.id !== expectedId)) throw new Error('Session changed')
  if (latest.summary?.trim() && !latest.retrySummary) return latest.summary
  return summarize(latest, checks, expectedId === undefined)
}

function setupHistory(
  getPage: (before: string | null, clear: boolean) => Promise<HistoryPage>,
  actions: HistoryActions
) {
  const dialog = byId<HTMLDialogElement>('history')
  const saved = byId('saved')
  const status = byId('history-message')
  const more = byId<HTMLButtonElement>('more')
  const clear = byId<HTMLButtonElement>('clear-history')
  let version = 0
  let next: string | null
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting || !dialog.open || !saved.contains(entry.target)) continue
      observer.unobserve(entry.target)
      entry.target.dispatchEvent(new Event('summarize'))
    }
  }, { root: dialog })

  async function load(clearAll = false) {
    const current = ++version
    status.textContent = clearAll ? 'Deleting…' : 'Loading…'
    more.hidden = clear.hidden = true
    try {
      const data = await getPage(next, clearAll)
      if (current !== version) return
      if (clearAll) {
        observer.disconnect()
        saved.replaceChildren()
      }
      appendSessions(saved, data.items, observer, actions)
      next = data.next
      status.textContent = saved.childElementCount ? '' : 'Your completed live checks will appear here.'
      more.hidden = !next
      clear.hidden = !saved.childElementCount
    } catch {
      if (current !== version) return
      status.textContent = 'Couldn’t update your history. Reopen it to try again.'
    }
  }
  byId('show-history').onclick = () => {
    next = null
    saved.replaceChildren()
    dialog.showModal()
    void load()
  }
  byId('back').onclick = () => dialog.close()
  dialog.onclose = () => {
    version++
    observer.disconnect()
    saved.replaceChildren()
  }
  more.onclick = () => void load()
  clear.onclick = () => {
    if (confirm('Permanently delete all saved checks from your history?')) void load(true)
  }
}
