import { appendSessions, speechOrder } from './history.js'
import { localHistoryPage, localSessionChecks, saveLocalSummary, type HistoryPage, type HistoryItem } from './local-history.js'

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
    setupHistory(localHistoryPage, latest => summarizeLocalSession(latest.listening, latest.id))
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
      say('Google sign-in didn’t finish. Try again or use email.')
      history.replaceState(null, '', '/')
    }
    setupEmail(changed)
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
  }, latest => summarize(latest))
  return config
}

function setupEmail(changed: () => void) {
  const dialog = byId<HTMLDialogElement>('email-dialog')
  const form = byId<HTMLFormElement>('login')
  const email = byId<HTMLInputElement>('email')
  const code = byId<HTMLInputElement>('code')
  const submit = byId<HTMLButtonElement>('submit')
  const error = byId('email-error')
  const hint = byId('sent')
  const edit = byId<HTMLButtonElement>('edit')
  let verifying = false

  function step(next: boolean) {
    verifying = next
    email.disabled = next
    code.disabled = !next
    byId('address-step').hidden = next
    byId('code-step').hidden = !next
    edit.hidden = !next
    error.textContent = ''
    code.value = ''
    hint.textContent = next ? 'We sent a code to ' + email.value + '. It expires in 10 minutes.' : ''
    submit.textContent = next ? 'Sign in' : 'Send code'
    if (dialog.open) (next ? code : email).focus()
  }

  step(false)
  byId('email-start').onclick = () => {
    dialog.showModal()
    const input = verifying ? code : email
    input.focus()
  }
  byId('cancel-login').onclick = () => dialog.close()
  edit.onclick = () => step(false)
  form.onsubmit = async event => {
    event.preventDefault()
    if (submit.disabled) return
    submit.disabled = true
    edit.disabled = true
    error.textContent = ''
    try {
      const response = verifying
        ? await request('/auth/verify', 'POST', { code: code.value.trim() })
        : await request('/auth/email', 'POST', { email: email.value.trim() })
      if (response.status === 409) return changed()
      if (response.ok) {
        if (verifying) return changed()
        return step(true)
      }
      if (response.status === 410) {
        step(false)
        error.textContent = 'That code has expired. Request a new one.'
      } else if (response.status === 429) {
        error.textContent = 'Too many requests. Wait a minute before trying again.'
      } else if (response.status === 400) {
        error.textContent = verifying ? 'Check the six digits and try again.' : 'Enter a valid email address.'
      } else {
        error.textContent = 'Couldn’t sign in. Try again or continue with Google.'
      }
    } catch {
      error.textContent = 'Check your connection and try again.'
    } finally {
      submit.disabled = false
      edit.disabled = false
    }
  }
}

const pending = new Map<number, Promise<string>>()

async function generate(latest: HistoryItem, checks?: HistoryItem[]) {
  const input = checks ? {
    checks: checks.sort(speechOrder).map(({ excerpt, followUp, interpretation, status, explanation }) => ({
      excerpt: (followUp ?? interpretation ?? excerpt).slice(0, 700), status, explanation: explanation.slice(0, 500)
    }))
  } : { listening: latest.listening, id: latest.id }
  const response = await request('/history/summary', 'POST', input)
  if (!response.ok) throw new Error('Summary unavailable')
  const { summary } = await response.json()
  if (checks) await saveLocalSummary(latest.id, summary)
  return summary
}

function summarize(latest: HistoryItem, checks?: HistoryItem[]) {
  const job = pending.get(latest.id) ?? generate(latest, checks).finally(() => pending.delete(latest.id))
  pending.set(latest.id, job)
  return job
}

export async function summarizeLocalSession(listening: string, expectedId?: number) {
  const checks = await localSessionChecks(listening)
  // The session index returns equal keys in insertion order, even when research finishes out of order.
  const latest = checks.at(-1)
  if (!latest || (expectedId !== undefined && latest.id !== expectedId)) throw new Error('Session changed')
  return latest.summary || summarize(latest, checks)
}

function setupHistory(
  getPage: (before: string | null, clear: boolean) => Promise<HistoryPage>,
  summarizeSession: (latest: HistoryItem) => Promise<string>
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
      appendSessions(saved, data.items, observer, summarizeSession)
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
