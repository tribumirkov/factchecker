import { SpeechBuffer, frameBytes } from './audio.js'

const transcriptionTimeout = 12000
const researchTimeout = 35000
const maxTranscriptsWaiting = 3
const maxResearchInFlight = 5
const maxClaims = 300

export function liveSession(provider, send, debit) {
  const speech = new SpeechBuffer()
  const capture = new AbortController()
  const research = new AbortController()
  const segments = []
  const seen = new Set()
  let handling = false
  let stopped = false
  let inFlight = 0
  let claimNumber = 0
  let previous = ''
  let previousAt = 0
  let contextExpiry
  let receivedFrames = 0
  let audioStartedAt

  const captureExpiry = setTimeout(() => {
    send({ type: 'notice', message: 'This listening session reached its time limit.' })
    stop()
  }, 60 * 60 * 1000)

  function clearContext() {
    clearTimeout(contextExpiry)
    previous = ''
  }

  function doneWhenSettled() {
    if (stopped && inFlight === 0) send({ type: 'done' })
  }

  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(captureExpiry)
    clearContext()
    speech.clear()
    capture.abort()
    segments.length = 0
    send({ type: 'stopped' })
    doneWhenSettled()
  }

  function hasAllowance(kind, amount) {
    if (!debit) return true
    try {
      if (debit(kind, amount)) return true
      send({ type: 'notice', message: 'You reached today’s live checking limit. You can try again tomorrow.' })
    } catch {
      send({ type: 'notice', message: 'Couldn’t start a check right now. Please try again later.' })
    }
    stop()
    return false
  }

  function check({ claim, excerpt }, atMs) {
    if (claimNumber >= maxClaims) {
      send({ type: 'notice', message: 'This session reached its claim limit.' })
      stop()
      return
    }

    const key = claim.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()
    if (!key || seen.has(key)) return
    if (inFlight < maxResearchInFlight && !hasAllowance('research', 1)) return
    seen.add(key)
    const id = String(++claimNumber)
    send({ type: 'claim', id, excerpt, atMs })
    if (inFlight >= maxResearchInFlight) {
      seen.delete(key)
      send({
        type: 'result', id, status: 'unavailable', sources: [],
        explanation: 'Too many checks were in progress. This check could not start.'
      })
      return
    }

    inFlight++
    const deadline = AbortSignal.timeout(researchTimeout)
    provider.verify(claim, AbortSignal.any([research.signal, deadline]))
      .then(result => {
        if (!research.signal.aborted) send({ type: 'result', id, ...result })
      })
      .catch(() => {
        seen.delete(key)
        if (research.signal.aborted) return
        send({
          type: 'result', id, status: 'unavailable', sources: [],
          explanation: deadline.aborted ? 'The source check took too long.' : 'The source check could not finish.'
        })
      })
      .finally(() => {
        inFlight--
        doneWhenSettled()
      })
  }

  async function drain() {
    if (handling) return
    handling = true
    try {
      while (!stopped && segments.length) {
        const { transcript, atMs } = segments[0]
        const text = await transcript
        if (stopped) break
        if (!text) {
          clearContext()
        } else {
          try {
            const context = atMs - previousAt < 18000 ? previous : ''
            const claims = await provider.select(text, context,
              AbortSignal.any([capture.signal, AbortSignal.timeout(8000)]))
            if (stopped) break
            previous = text
            previousAt = atMs
            clearTimeout(contextExpiry)
            contextExpiry = setTimeout(clearContext, 18000)
            for (const claim of claims) {
              if (stopped) break
              check(claim, atMs)
            }
          } catch {
            if (!stopped) send({ type: 'notice', message: 'A speech segment could not be checked.' })
            clearContext()
          }
        }
        segments.shift()
      }
    } finally {
      handling = false
    }
  }

  return {
    audio(frame) {
      if (stopped || frame.length !== frameBytes) return
      const now = performance.now()
      audioStartedAt ??= now
      receivedFrames++
      if (receivedFrames * 100 > now - audioStartedAt + 3000) {
        send({ type: 'notice', message: 'Audio stopped because it arrived too far ahead of real time.' })
        stop()
        return
      }
      const segment = speech.push(frame)
      if (!segment) return
      if (segments.length >= maxTranscriptsWaiting) {
        send({ type: 'notice', message: 'Some speech was skipped while transcription caught up.' })
        return
      }
      if (!hasAllowance('audio', segment.durationMs)) return

      const transcript = provider.transcribe(segment.wav,
        AbortSignal.any([capture.signal, AbortSignal.timeout(transcriptionTimeout)]))
        .catch(() => {
          if (!stopped) send({ type: 'notice', message: 'A speech segment could not be transcribed.' })
          return ''
        })
      segments.push({ transcript, atMs: segment.atMs })
      void drain()
    },
    stop,
    close() {
      research.abort()
      stop()
      seen.clear()
    }
  }
}

export function sampleSession(turns, send) {
  const speechTimers = new Set()
  const resultTimers = new Set()
  let stopped = false

  function schedule(timers, callback, delay) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      callback()
    }, delay)
    timers.add(timer)
  }

  function finish() {
    if (stopped && !resultTimers.size) send({ type: 'done' })
  }

  function stop() {
    if (stopped) return
    stopped = true
    speechTimers.forEach(clearTimeout)
    speechTimers.clear()
    send({ type: 'stopped' })
    finish()
  }

  turns.forEach(({ atMs, text, result }, index) => {
    if (!result) return
    const id = String(index + 1)
    schedule(speechTimers, () => {
      const { status, explanation, source, delayMs } = result
      send({ type: 'claim', id, excerpt: text, atMs })
      schedule(resultTimers, () => {
        send({ type: 'result', id, status, explanation, sources: [{ ...source, offset: explanation.length }] })
        finish()
      }, delayMs)
    }, atMs)
  })
  schedule(speechTimers, stop, Math.max(0, ...turns.map(turn => turn.atMs)) + 800)
  return {
    stop,
    close() {
      speechTimers.forEach(clearTimeout)
      resultTimers.forEach(clearTimeout)
    }
  }
}
