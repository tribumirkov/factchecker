import { keepScreenAwake, openMicrophone } from './capture.js'
import type { SessionEvent, Status } from './events.js'

type Mode = 'idle' | 'connecting' | 'live' | 'sample' | 'review'
type Card = { verdict: HTMLSpanElement; detail: HTMLParagraphElement }

function byId<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T
}

const feed = byId<HTMLElement>('feed')
const cards = byId<HTMLOListElement>('cards')
const empty = byId<HTMLElement>('empty')
const primary = byId<HTMLButtonElement>('primary')
const secondary = byId<HTMLButtonElement>('secondary')
const latest = byId<HTMLButtonElement>('latest')
const notice = byId<HTMLParagraphElement>('notice')
const cardById = new Map<string, Card>()
const labels: Record<Status, string> = {
  supported: '✓ Supported',
  contradicted: '✕ Contradicted',
  unclear: '? Unclear',
  unavailable: 'Couldn’t check'
}

let mode: Mode = 'idle'
let liveAvailable = false
const originSupportsMic = window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia)
let connection: WebSocket | undefined
let microphone: AbortController | undefined
let generation = 0
let fromSample = false
let finished = false
let pending = 0
let newBelow = false

function render() {
  const status = byId('session-status')
  status.dataset.state = mode
  status.textContent = {
    idle: 'Ready',
    connecting: 'Starting',
    live: 'Listening',
    sample: 'Sample',
    review: finished ? 'Session ended' : 'Finishing checks'
  }[mode]

  const active = mode === 'live' || mode === 'sample' || mode === 'connecting'
  primary.dataset.stop = String(active)
  primary.disabled = mode === 'idle' && !liveAvailable
  primary.textContent = {
    idle: 'Start listening',
    connecting: 'Cancel',
    live: 'Stop listening',
    sample: 'Stop sample',
    review: liveAvailable ? 'Start new session' : 'Replay sample'
  }[mode]
  secondary.hidden = active
  secondary.textContent = mode === 'idle' ? 'Try a sample town hall' : 'Clear session'

  empty.hidden = cardById.size > 0
  byId('feed-heading').hidden = cardById.size === 0
  byId('feed-title').textContent = fromSample ? 'Town hall sample' : 'Claim feed'
  byId('claim-count').textContent = `${cardById.size} ${cardById.size === 1 ? 'claim' : 'claims'}${pending ? ` · ${pending} checking` : ''}`
  byId('empty-title').textContent = {
    idle: 'Live fact checks',
    connecting: 'Starting…',
    live: 'Listening for claims',
    sample: 'Town hall sample',
    review: 'No claims captured'
  }[mode]
  byId('empty-copy').textContent = {
    idle: 'Follow the claims in a public talk and see what the sources say.',
    connecting: 'Allow microphone access when your browser asks.',
    live: 'Checkable statements will appear here as the speaker talks.',
    sample: 'Watch checks appear from a sample public talk.',
    review: 'You can start another session at any time.'
  }[mode]
  byId('footnote').textContent = mode === 'live' || (mode === 'idle' && liveAvailable)
    ? 'Keep this screen open. Audio is sent for cloud transcription.'
    : mode === 'idle' && !liveAvailable
      ? (originSupportsMic ? 'Live listening requires a server API key.' : 'Live listening requires HTTPS or localhost.')
      : ''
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
  cards.replaceChildren()
  pending = 0
  newBelow = false
  latest.hidden = true
  fromSample = false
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
    const item = document.createElement('li')
    item.className = 'card'
    const head = document.createElement('div')
    head.className = 'card-top'
    const verdict = document.createElement('span')
    verdict.className = 'verdict'
    const spinner = document.createElement('span')
    spinner.className = 'spinner'
    spinner.setAttribute('aria-hidden', 'true')
    verdict.append(spinner, 'Checking…')
    const time = document.createElement('time')
    const seconds = Math.floor(event.atMs / 1000)
    time.dateTime = `PT${seconds}S`
    time.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
    head.append(verdict, time)
    const quote = document.createElement('blockquote')
    quote.dir = 'auto'
    quote.textContent = `“${event.excerpt}”`
    const detail = document.createElement('p')
    detail.className = 'explanation'
    detail.dir = 'auto'
    detail.hidden = true
    item.append(head, quote, detail)
    cards.append(item)
    cardById.set(event.id, { verdict, detail })
    pending++
  }, true)
}

function setResult(event: Extract<SessionEvent, { type: 'result' }>) {
  const card = cardById.get(event.id)
  if (!card || card.verdict.dataset.status) return
  changeFeed(() => {
    card.verdict.dataset.status = event.status
    card.verdict.textContent = labels[event.status]
    const detail = card.detail
    let offset = 0
    for (const { url, title, offset: segmentEnd } of event.sources) {
      let target: URL
      try { target = new URL(url) } catch { continue }
      if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) continue
      const link = document.createElement('a')
      link.href = target.href
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.className = 'source'
      link.textContent = title
      detail.append(event.explanation.slice(offset, segmentEnd), link)
      offset = segmentEnd
    }
    detail.append(event.explanation.slice(offset))
    detail.hidden = false
    pending--
  })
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
  if (mode === 'connecting' || (mode === 'sample' && connection?.readyState === WebSocket.CONNECTING)) {
    reset()
    render()
    return
  }
  if (mode !== 'live' && mode !== 'sample') return
  mode = 'review'
  if (connection?.readyState === WebSocket.OPEN) {
    connection.send('stop')
    render()
  } else {
    endUnexpectedly('The listening connection was interrupted.')
  }
}

async function start(next: 'live' | 'sample') {
  reset()
  const current = generation
  fromSample = next === 'sample'
  mode = next === 'sample' ? 'sample' : 'connecting'
  render()

  const url = new URL('/session', location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('mode', next)
  const socket = new WebSocket(url)
  connection = socket
  const capture = next === 'live' ? new AbortController() : undefined
  microphone = capture
  const connectionTimer = window.setTimeout(() => {
    if (current === generation && !finished) endUnexpectedly('Could not connect to the listening server.')
  }, 8000)

  let ready = false
  let micReady = false
  function showLive() {
    if (!ready || !micReady || generation !== current || mode !== 'connecting') return
    mode = 'live'
    if (capture) void keepScreenAwake(capture.signal)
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
        capture?.abort()
        mode = 'review'
        render()
        break
      case 'done':
        capture?.abort()
        mode = 'review'
        finished = true
        render()
        break
    }
  })
  socket.addEventListener('close', () => {
    clearTimeout(connectionTimer)
    if (current === generation && !finished) endUnexpectedly('The listening connection was interrupted.')
  })

  if (!capture) return
  try {
    await openMicrophone(capture.signal, frame => {
      if (!ready || mode !== 'live' || current !== generation || socket.readyState !== WebSocket.OPEN) return
      if (socket.bufferedAmount > 96000) {
        endUnexpectedly('The connection was too slow to keep listening.')
        return
      }
      socket.send(frame)
    }, () => {
      if (current !== generation || mode !== 'live') return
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
  if (mode === 'live' || mode === 'sample' || mode === 'connecting') stopListening()
  else if (mode === 'review' && !liveAvailable) void start('sample')
  else if (liveAvailable) void start('live')
})
secondary.addEventListener('click', () => {
  if (mode === 'idle') void start('sample')
  else {
    reset()
    render()
  }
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
  if (document.hidden && mode === 'live') {
    say('Listening stopped when the screen left the foreground.')
    stopListening()
  }
})
window.addEventListener('pagehide', () => {
  reset()
  render()
})

try {
  const response = await fetch('/config')
  const config = await response.json() as { live: boolean }
  liveAvailable = config.live && originSupportsMic
} catch {
  say('Could not load the listening settings.')
}
render()
