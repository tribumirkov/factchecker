import { keepScreenAwake, openMicrophone } from './capture.js'
import { byId, setupAccount, summarizeLocalSession } from './account.js'
import { claimCard } from './card.js'
import { saveLocalCheck } from './local-history.js'
import type { SessionEvent } from './events.js'

type Mode = 'idle' | 'connecting' | 'live' | 'review'
const feed = byId<HTMLElement>('feed')
const cards = byId<HTMLOListElement>('cards')
const empty = byId<HTMLElement>('empty')
const primary = byId<HTMLButtonElement>('primary')
const clearSession = byId<HTMLButtonElement>('clear-session')
const latest = byId<HTMLButtonElement>('latest')
const notice = byId<HTMLParagraphElement>('notice')
const cardById = new Map<string, ReturnType<typeof claimCard> & { heard: number }>()
let signedIn = false
let signInRequired = false
let localHistory = false
const localWrites: Promise<void>[] = []

let mode: Mode = 'idle'
let liveAvailable = false
const originSupportsMic = window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia)
let connection: WebSocket | undefined
let microphone: AbortController | undefined
let generation = 0
let started = 0
let listening = ''
let finished = false
let pending = 0
let newBelow = false

function render() {
  const status = byId('session-status')
  status.dataset.state = mode
  document.body.dataset.mode = mode
  status.textContent = {
    idle: 'Ready',
    connecting: 'Starting',
    live: 'Listening',
    review: finished ? 'Session ended' : 'Finishing checks'
  }[mode]

  const active = mode === 'live' || mode === 'connecting'
  const canReview = mode === 'idle' || (mode === 'review' && finished)
  const login = signInRequired && mode === 'idle'
  byId('account').hidden = !signedIn || !canReview
  status.hidden = !byId('account').hidden || login
  byId('signin').hidden = !login
  primary.hidden = login
  primary.dataset.stop = String(active)
  primary.disabled = (mode === 'idle' && !liveAvailable) || (mode === 'review' && !finished)
  primary.textContent = {
    idle: 'Start listening',
    connecting: 'Cancel',
    live: 'Stop listening',
    review: 'Start new session'
  }[mode]
  byId('session-actions').hidden = !canReview || !(signedIn || localHistory)
  clearSession.hidden = mode !== 'review'

  empty.hidden = cardById.size > 0
  byId('feed-heading').hidden = cardById.size === 0
  byId('claim-count').textContent = `${cardById.size} ${cardById.size === 1 ? 'claim' : 'claims'}${pending ? ` · ${pending} checking` : ''}`
  byId('empty-title').textContent = {
    idle: 'Live fact checks',
    connecting: 'Starting…',
    live: 'Listening for claims',
    review: finished ? 'No claims captured' : 'Microphone off'
  }[mode]
  byId('empty-copy').textContent = {
    idle: login ? 'Sign in to check a public talk as it happens and keep the evidence in your history.'
      : 'Follow the claims in a public talk and see what the sources say.',
    connecting: 'Allow microphone access when your browser asks.',
    live: 'Checkable statements will appear here as the speaker talks.',
    review: finished ? 'You can start another session at any time.'
      : 'We’re checking the last words we heard.'
  }[mode]
  let note = ''
  if (mode === 'live') note = 'Microphone on · Keep this screen open.'
  else if (login) note = 'New here? Signing in creates your account.'
  else if (mode === 'idle' && liveAvailable) {
    note = 'OpenAI processes this talk’s audio and transcript and summarizes checks. Excerpts and results are saved ' +
      (signedIn ? 'to your account.' : 'in this browser.')
  } else if (mode === 'idle') {
    note = originSupportsMic ? 'Live listening is unavailable.' : 'Open the secure site to use the microphone.'
  } else if (mode === 'review' && finished && cardById.size) {
    note = 'Clearing this session keeps saved checks in your history.'
  }
  byId('footnote').textContent = note
}

function say(message = '') {
  notice.textContent = message
  notice.hidden = !message
}

function reset() {
  generation++
  connection?.close()
  connection = undefined
  microphone?.abort()
  microphone = undefined
  cardById.clear()
  localWrites.length = 0
  cards.replaceChildren()
  pending = 0
  newBelow = false
  latest.hidden = true
  finished = false
  mode = 'idle'
  say()
}

function nearBottom() {
  return feed.scrollHeight - feed.scrollTop - feed.clientHeight <= 36
}

function changeFeed(mutate: () => void, appended = false) {
  const follow = nearBottom()
  const top = feed.getBoundingClientRect().top
  const anchor = follow ? undefined : Array.from(cards.children)
    .find(item => item.getBoundingClientRect().bottom > top)
  const before = anchor?.getBoundingClientRect().top
  mutate()
  render()

  if (follow) {
    feed.scrollTop = feed.scrollHeight
  } else {
    if (anchor && before !== undefined) feed.scrollTop += anchor.getBoundingClientRect().top - before
    if (appended) newBelow = true
  }
  latest.hidden = !newBelow
}

function addClaim(event: Extract<SessionEvent, { type: 'claim' }>) {
  if (cardById.has(event.id)) return
  changeFeed(() => {
    const card = claimCard(event, event.atMs)
    cards.append(card.item)
    cardById.set(event.id, { ...card, heard: started + event.atMs })
    pending++
  }, true)
}

function setResult(event: Extract<SessionEvent, { type: 'result' }>) {
  const card = cardById.get(event.id)
  if (!card || card.verdict.dataset.status) return
  changeFeed(() => {
    card.finish(event)
    pending--
  })
  if (localHistory && event.status !== 'unavailable') {
    const current = generation
    const { status, explanation, sources } = event
    localWrites.push(saveLocalCheck({
      listening, position: Number(event.id), heard: card.heard, excerpt: card.excerpt,
      followUp: card.followUp, interpretation: card.interpretation, status, explanation, sources
    }).catch(() => {
      if (current === generation) say('A check could not be saved to this browser’s history.')
    }))
  }
}

function endUnexpectedly(message: string) {
  microphone?.abort()
  connection?.close()
  mode = 'review'
  finished = true
  for (const [id, card] of cardById) {
    if (!card.verdict.dataset.status) {
      setResult({ type: 'result', id, status: 'unavailable', explanation: message, sources: [] })
    }
  }
  say(message)
  render()
}

function stopListening() {
  microphone?.abort()
  if (mode === 'connecting') {
    reset()
    render()
    return
  }
  if (mode !== 'live') return
  mode = 'review'
  if (connection?.readyState === WebSocket.OPEN) {
    connection.send('stop')
    render()
  } else {
    endUnexpectedly('The listening connection was interrupted.')
  }
}

async function start() {
  reset()
  const current = generation
  mode = 'connecting'
  render()

  const url = new URL('/session?mode=live', location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url)
  connection = socket
  const capture = new AbortController()
  microphone = capture
  const connectionTimer = window.setTimeout(() => {
    if (current === generation && !finished) endUnexpectedly('Could not connect to the listening server.')
  }, 8000)

  let ready = false
  let micReady = false
  function showLive() {
    if (!ready || !micReady || generation !== current || mode !== 'connecting') return
    mode = 'live'
    started = Date.now()
    listening = new Date(started).toISOString() + '/' + crypto.randomUUID()
    void keepScreenAwake(capture.signal)
    render()
  }

  socket.addEventListener('message', message => {
    if (current !== generation || finished) return
    const event = JSON.parse(message.data) as SessionEvent
    switch (event.type) {
      case 'ready':
        clearTimeout(connectionTimer)
        ready = true
        showLive()
        break
      case 'claim':
        addClaim(event)
        break
      case 'result':
        setResult(event)
        break
      case 'notice':
        say(event.message)
        break
      case 'stopped':
        capture.abort()
        mode = 'review'
        render()
        break
      case 'done':
        capture.abort()
        mode = 'review'
        finished = true
        render()
        if (localWrites.length && !event.interrupted) {
          const completed = listening
          void Promise.all(localWrites).then(() => summarizeLocalSession(completed))
            .catch(() => { /* History can retry. */ })
        }
        break
    }
  })
  socket.addEventListener('close', () => {
    clearTimeout(connectionTimer)
    if (current !== generation || finished) return
    endUnexpectedly(ready ? 'The listening connection was interrupted.'
      : 'Couldn’t connect. Check that you’re not already listening on another device.')
    if (signedIn) {
      void fetch('/config').then(async response => {
        if (response.ok && !(await response.json()).signedIn && current === generation) location.replace('/')
      }).catch(() => { /* Keep the retry control available when offline. */ })
    }
  })

  try {
    await openMicrophone(capture.signal, frame => {
      if (!ready || mode !== 'live' || current !== generation || socket.readyState !== WebSocket.OPEN) return
      if (socket.bufferedAmount > 96000) {
        endUnexpectedly('The connection was too slow to keep listening.')
        return
      }
      socket.send(frame)
    }, () => {
      if (current !== generation || (mode !== 'live' && mode !== 'connecting')) return
      say('Microphone access ended.')
      stopListening()
    })
    micReady = true
    showLive()
  } catch (error) {
    if (current !== generation || capture.signal.aborted) return
    const message = error instanceof DOMException && error.name === 'NotAllowedError'
      ? 'Microphone permission was denied. Allow access in your browser to try again.'
      : 'Could not start the microphone. Check that a microphone is available.'
    reset()
    say(message)
    render()
  }
}

primary.addEventListener('click', () => {
  if (mode === 'live' || mode === 'connecting') stopListening()
  else if (liveAvailable) void start()
})
clearSession.addEventListener('click', () => {
  reset()
  render()
})
latest.addEventListener('click', () => {
  feed.scrollTop = feed.scrollHeight
  feed.focus({ preventScroll: true })
})
feed.addEventListener('scroll', () => {
  if (nearBottom()) {
    newBelow = false
    latest.hidden = true
  }
}, { passive: true })
document.addEventListener('visibilitychange', () => {
  if (document.hidden && (mode === 'live' || mode === 'connecting')) {
    say('Listening stopped when the screen left the foreground.')
    stopListening()
  }
})
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload()
})
window.addEventListener('pagehide', () => {
  byId('saved').replaceChildren()
  reset()
  render()
})

try {
  const config = await setupAccount(say, reset)
  signedIn = config.signedIn
  localHistory = !config.accounts
  signInRequired = config.accounts && !signedIn
  liveAvailable = config.live && originSupportsMic
} catch {
  say('Could not load the listening settings.')
}
render()
