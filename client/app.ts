import { keepScreenAwake, openMicrophone } from './capture.js'
import { byId, setupAccount, summarizeLocalSession } from './account.js'
import { claimCard } from './card.js'
import { saveLocalCheck } from './local-history.js'
import type { Activity, SessionEvent } from './events.js'

type Mode = 'idle' | 'connecting' | 'live' | 'review'
const feed = byId<HTMLElement>('feed')
const cards = byId<HTMLOListElement>('cards')
const empty = byId<HTMLElement>('empty')
const wave = byId<HTMLElement>('wave')
const progress = byId<HTMLElement>('listening-progress')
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
let trialModel: string | undefined
const originSupportsMic = window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia)
let connection: WebSocket | undefined
let microphone: AbortController | undefined
let generation = 0
let started = 0
let listening = ''
let finished = false
let pending = 0
const activityText: Record<Activity, string> = {
  listening: 'Waiting for speech…',
  audio: 'Hearing audio…',
  brief: 'That sound was too short to transcribe.',
  transcribing: 'Transcribing speech…',
  recovering: 'Trying that audio again with adjusted volume…',
  unheard: 'I heard sound but couldn’t make out the words. Please repeat the sentence.',
  transcriptionFailed: 'Transcription failed for that part. Please repeat the sentence.',
  selecting: 'Looking for checkable claims…',
  continuation: 'Waiting for the rest of the statement…',
  noClaim: 'No new public claim found in that speech.'
}
let activity: Activity = 'listening'
let quietInput = false

function render() {
  const status = byId('session-status')
  status.dataset.state = mode
  document.body.dataset.mode = mode
  status.textContent = {
    idle: '',
    connecting: 'Starting',
    live: 'Listening',
    review: finished ? 'Session ended' : 'Finishing checks'
  }[mode]

  const active = mode === 'live' || mode === 'connecting'
  const canReview = mode === 'idle' || (mode === 'review' && finished)
  const login = signInRequired && mode === 'idle'
  byId('account').hidden = !signedIn || !canReview
  status.hidden = mode === 'idle' || !byId('account').hidden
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
  if (mode !== 'live' || empty.hidden) wave.style.removeProperty('--level')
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
    live: quietInput ? 'The microphone is quiet. Check which input your browser is using.' : activityText[activity],
    review: !finished ? 'We’re checking the last words we heard.'
      : activity === 'unheard' ? 'The last sound had no recognizable words.'
      : activity === 'transcriptionFailed' ? 'The last part could not be transcribed.'
      : activity === 'brief' || activity === 'noClaim'
        ? activityText[activity] : 'You can start another session at any time.'
  }[mode]
  let note = ''
  if (mode === 'live') note = cardById.size && activity !== 'listening'
    ? 'Microphone on · ' + activityText[activity] : 'Microphone on · Keep this screen open.'
  else if (login) note = 'New here? Signing in creates your account.'
  else if (mode === 'idle' && liveAvailable) {
    note = 'OpenAI processes this talk’s audio and transcript and summarizes checks. Excerpts and results are saved ' +
      (signedIn ? 'to your account.' : 'in this browser.')
    if (trialModel) note = trialModel + ' trial · Higher API costs. ' + note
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
  activity = 'listening'
  quietInput = false
  progress.hidden = true
  progress.textContent = ''
  feed.scrollTop = 0
  latest.hidden = true
  finished = false
  mode = 'idle'
  say()
}

function atLatest() {
  return feed.scrollTop <= 2
}

function changeFeed(mutate: () => void, newClaim = false) {
  const follow = atLatest()
  const top = feed.getBoundingClientRect().top
  const anchor = follow ? undefined : Array.from(cards.children)
    .find(item => item.getBoundingClientRect().bottom > top)
  const before = anchor?.getBoundingClientRect().top
  mutate()
  render()

  if (follow) {
    feed.scrollTop = 0
    latest.hidden = true
  } else {
    if (anchor && before !== undefined) feed.scrollTop += anchor.getBoundingClientRect().top - before
    if (newClaim) latest.hidden = false
  }
}

function addClaim(event: Extract<SessionEvent, { type: 'claim' }>) {
  if (cardById.has(event.id)) return
  changeFeed(() => {
    const card = claimCard(event, event.atMs)
    cards.prepend(card.item)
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

// Display the level of the same 100 ms PCM frame that goes to the server.
function showInputLevel(frame: ArrayBuffer) {
  const samples = new Int16Array(frame)
  let energy = 0
  for (const sample of samples) energy += sample * sample
  const rms = Math.sqrt(energy / samples.length) / 32768
  const level = Math.min(1.6, 0.18 + Math.log1p(rms * 1000) / 3)
  wave.style.setProperty('--level', level.toFixed(2))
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
      case 'activity':
        if (mode === 'live' && activity !== event.stage) {
          activity = event.stage
          quietInput = false
          render()
        }
        break
      case 'progress': {
        const { seconds, wordCount, passages } = event
        progress.hidden = false
        progress.textContent = `${seconds}s received · ${wordCount} ${wordCount === 1 ? 'word' : 'words'} heard · ` +
          `${passages} ${passages === 1 ? 'passage' : 'passages'} reviewed`
        const quiet = seconds >= 5 && !wordCount && activity === 'listening'
        if (quietInput !== quiet) {
          quietInput = quiet
          render()
        }
        break
      }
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
      // Permission alone cannot tell us whether the audio graph is delivering frames.
      if (!micReady) {
        micReady = true
        showLive()
      }
      if (!ready || mode !== 'live' || current !== generation || socket.readyState !== WebSocket.OPEN) return
      if (socket.bufferedAmount > 96000) {
        endUnexpectedly('The connection was too slow to keep listening.')
        return
      }
      if (!empty.hidden) showInputLevel(frame)
      socket.send(frame)
    }, message => {
      if (current !== generation || (mode !== 'live' && mode !== 'connecting')) return
      stopListening()
      say(message)
    })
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
  feed.scrollTop = 0
  latest.hidden = true
  feed.focus({ preventScroll: true })
})
feed.addEventListener('scroll', () => {
  if (atLatest()) latest.hidden = true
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
  trialModel = config.trialModel === 'gpt-6.3-astra' ? 'GPT-6.3 Astra' : config.trialModel
} catch {
  say('Could not load the listening settings.')
}
render()
