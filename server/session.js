import { SpeechBuffer, frameBytes, frameMs, pauseMs, quietMs } from './audio.js'
import { claimKey, claimSpans, endsInPause } from './provider.js'

const transcriptionTimeout = 12000
const selectionTimeout = 8000
const researchTimeout = 35000
const captureLimit = 60 * 60 * 1000
const maxTurnMs = 12000
const maxTranscriptsWaiting = 3
const maxResearchInFlight = 5
const maxClaims = 300

// Stop can leave transcripts in flight, up to three sequential selections,
// a wait for a research slot and a full search. Allow time to deliver results.
export const socketLifetime = captureLimit + transcriptionTimeout + maxTranscriptsWaiting * selectionTimeout
  + 2 * researchTimeout + 14000

// The last assertion can include other claims with shared or nested quotes.
function locateClaims(text, selection, atLimit) {
  const claims = atLimit && !selection.unfinished && selection.repeats
    ? [...selection.claims, ...selection.repeats] : selection.claims
  const spans = claimSpans(text, claims)
  let split = text.length
  if (atLimit && !selection.unfinished) {
    const overlaps = (end, next) => end > next && /[^\p{P}\s]/u.test(text.slice(next, end))
    // First group overlapping quotes. Then carry their uncommitted sentence
    // so a short excerpt cannot split off a qualification, range or prefix.
    for (let i = spans.length - 1; i >= 0; i--) {
      const { claim, start, end } = spans[i]
      const final = overlaps(end, spans.at(-1).start)
      if (overlaps(end, split) || (final && (claim.paused === true || /^[\p{P}\s]*$/u.test(text.slice(end))))) {
        split = Math.min(split, start)
      }
    }
    if (split < text.length) {
      const previousEnd = Math.max(0, ...spans.filter(span => span.start < split).map(span => Math.min(span.end, split)))
      // Keep the uncommitted context since the last question. A period can
      // be part of a name, geographic qualifier (U.S.) or decimal number.
      const gap = text.slice(previousEnd, split)
      const context = gap.split(/[?؟？!！。]/u).at(-1)
      split -= context.replace(/^\s*(?:—|…|\.\.\.)?\s*/u, '').length
    }
  }
  return { spans, split }
}

export function liveSession(provider, send, debit, connected = () => true) {
  const speech = new SpeechBuffer()
  const capture = new AbortController()
  const research = new AbortController()
  const turns = []
  const seen = new Set()
  let pending = []
  let waiting = 0
  let handling = false
  let stopped = false
  let done = false
  let inFlight = 0
  const researchQueue = []
  let claimNumber = 0
  let previous = ''
  let unfinished
  let preview
  let receivedFrames = 0
  let audioStartedAt
  let started

  const captureExpiry = setTimeout(() => {
    send({ type: 'notice', message: 'This listening session reached its time limit.' })
    discard()
  }, captureLimit)

  function clearContext() {
    preview = undefined
    previous = ''
    unfinished = undefined
  }

  function doneWhenSettled() {
    if (!done && stopped && !handling && inFlight === 0 && !researchQueue.length) {
      done = true
      send({ type: 'done' })
    }
  }

  function endCapture() {
    if (stopped) return
    stopped = true
    clearTimeout(captureExpiry)
    send({ type: 'stopped' })
  }

  // A disconnect or limit must never start new paid work.
  function discard() {
    endCapture()
    clearContext()
    speech.clear()
    capture.abort()
    for (const { id, timer } of researchQueue.splice(0)) {
      clearTimeout(timer)
      if (research.signal.aborted) continue
      send({
        type: 'result', id, status: 'unavailable', sources: [],
        explanation: 'This check could not start before the session limit.'
      })
    }
    turns.length = 0
    pending = []
    doneWhenSettled()
  }

  function close() {
    research.abort()
    discard()
    seen.clear()
  }

  function hasAllowance(kind, amount) {
    if (!connected()) {
      close()
      return false
    }
    if (!debit) return true
    try {
      if (debit(kind, amount)) return true
      send({ type: 'notice', message: 'You reached today’s live checking limit. You can try again tomorrow.' })
    } catch {
      send({ type: 'notice', message: 'Couldn’t start a check right now. Please try again later.' })
    }
    discard()
    return false
  }

  function check({ claim, excerpt }, atMs) {
    if (claimNumber >= maxClaims) {
      send({ type: 'notice', message: 'This session reached its claim limit.' })
      discard()
      return
    }

    const key = claimKey(claim)
    if (!key || seen.has(key)) return
    if (inFlight < maxResearchInFlight && !hasAllowance('research', 1)) return
    seen.add(key)
    const id = String(++claimNumber)
    send({ type: 'claim', id, excerpt, atMs })
    const request = { id, key, claim, heardOn: new Date(started + atMs).toISOString().slice(0, 10) }
    if (inFlight >= maxResearchInFlight) {
      // Reselection can release several turns together. Queue time is bounded
      // separately and costs no research allowance.
      researchQueue.push(request)
      request.timer = setTimeout(() => {
        researchQueue.splice(researchQueue.indexOf(request), 1)
        seen.delete(key)
        send({ type: 'result', id, status: 'unavailable', sources: [], explanation: 'The wait for a source check was too long.' })
        doneWhenSettled()
      }, researchTimeout)
      return
    }

    startResearch(request)
  }

  function startResearch({ id, key, claim, timer, heardOn }) {
    clearTimeout(timer)
    inFlight++
    const deadline = AbortSignal.timeout(researchTimeout)
    provider.verify(claim, AbortSignal.any([research.signal, deadline]), heardOn)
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
        if (researchQueue.length && !capture.signal.aborted && hasAllowance('research', 1)) {
          startResearch(researchQueue.shift())
        }
        doneWhenSettled()
      })
  }

  // A provisional selection can be superseded by more speech. Only drain commits
  // a selection to this session's transcript and starts evidence searches.
  async function selectTurn(turn, signal, draft) {
    // A previous selection may have completed after this turn was already queued.
    releasePausedClaims(turn[0].atMs)
    const texts = await Promise.all(turn.map(part => part.transcript))
    if (signal.aborted) return {}
    if (!connected()) {
      close()
      return {}
    }
    const parts = texts.map((text, index) => ({ text: text || '[missing audio]', atMs: turn[index].atMs }))
    if (unfinished) parts.unshift(...unfinished.parts.map(part => ({ ...part })))
    // Each clip is punctuated in isolation. Drop a clip-final full stop at a join
    // so the selector can hear a continuation. Preserve initials like U.S. and questions.
    for (const part of parts.slice(0, -1)) {
      part.text = part.text.replace(/([\p{L}\p{N}]{2,})[.。]$/u, '$1')
    }
    const current = parts.map(part => part.text).join(' ')
    // A missing span could change the meaning of either side of the gap.
    if (texts.some(text => !text)) return { current }
    try {
      if (draft) draft.selecting = true
      // Reconsider held assertions without using up the next turn's slots.
      let held
      if (unfinished?.slots.length) {
        const prefix = parts.slice(0, unfinished.parts.length).map(part => part.text).join(' ')
        held = {
          length: prefix.length,
          slots: unfinished.slots.map(({ start, end }) => ({ start, end: Math.min(end, prefix.length) }))
        }
      }
      const selection = await provider.select(current, previous,
        AbortSignal.any([signal, AbortSignal.timeout(selectionTimeout)]), held)
      return { current, parts, selection, held }
    } catch {
      return { current, failed: true }
    }
  }

  function appendContext(text) {
    if (text) previous = previous ? previous + '\n' + text : text
  }

  // At a clip limit the selector may already have a complete claim even though
  // the speaker has paused. Reuse it after quiet or Stop. Resumed speech instead
  // takes the usual path through selectTurn with the exact carried suffix.
  function releasePausedClaims(nextAtMs) {
    if (!unfinished?.checks) return
    if (nextAtMs === undefined) {
      if (handling) return
      nextAtMs = pending[0]?.atMs ?? speech.activeSinceMs ?? (stopped ? Infinity : receivedFrames * frameMs)
    }
    if (nextAtMs - unfinished.endMs < unfinished.waitMs) return
    const { checks, text } = unfinished
    unfinished = undefined
    appendContext(text)
    for (const { claim, atMs } of checks) {
      if (capture.signal.aborted) break
      check(claim, atMs)
    }
  }

  function commit({ current, parts, selection, failed, held }, forcedEndMs) {
    if (failed) send({ type: 'notice', message: 'A speech segment could not be checked.' })
    const slots = held?.slots ?? []
    unfinished = undefined
    if (!selection) {
      appendContext(current.trimEnd())
      return
    }
    const complete = current.slice(0, current.length - selection.unfinished.length)
    const { spans, split } = locateClaims(complete, selection, forcedEndMs !== undefined)
    appendContext(complete.slice(0, split).trimEnd())

    // A turn may contain several separate claims. Date each at its first spoken part.
    function position(index) {
      for (let i = 0; i < parts.length; i++) {
        if (index <= parts[i].text.length) return { i, offset: index }
        index -= parts[i].text.length + 1
      }
    }

    if (split < current.length) {
      const { i, offset } = position(split)
      const tail = parts.slice(i)
      tail[0] = { ...tail[0], text: tail[0].text.slice(offset) }
      unfinished = { text: current.slice(split), parts: tail, slots: [] }
      if (selection.unfinished) {
        // A new qualifier can reopen an assertion. Keep its selection slot
        // while dropping the now-incomplete version from eligible checks.
        unfinished.slots = slots.filter(slot => slot.end > split).map(slot => ({
          start: Math.max(0, slot.start - split), end: slot.end - split
        }))
      } else {
        unfinished.checks = []
        unfinished.endMs = forcedEndMs
        // Even a ready assertion can end mid-word at the size limit.
        // Wait for the same minimum quiet as an ordinary preview.
        unfinished.waitMs = selection.ready && !endsInPause(current) ? quietMs : pauseMs
      }
    }
    const heldKeys = new Set()
    for (const { claim, start, end, spoken } of spans) {
      if (capture.signal.aborted) break
      const atMs = parts[position(spoken).i].atMs
      if (start >= split) {
        const key = claimKey(claim.claim)
        if (heldKeys.has(key)) continue
        heldKeys.add(key)
        unfinished.checks.push({ claim, atMs })
        unfinished.slots.push({ start: start - split, end: end - split })
      } else check(claim, atMs)
    }
  }

  async function drain() {
    if (handling) return
    handling = true
    try {
      while (turns.length && !capture.signal.aborted) {
        const { turn, draft, forcedEndMs, gapAtMs, short } = turns.shift()
        if (gapAtMs !== undefined) {
          releasePausedClaims(gapAtMs)
          if (short && !unfinished) continue
          if (short) send({ type: 'notice', message: 'A short speech fragment could not be transcribed.' })
          if (unfinished) appendContext(unfinished.text)
          unfinished = undefined
          appendContext('[missing audio]')
          continue
        }
        try {
          const result = await (draft ?? selectTurn(turn, capture.signal))
          if (!capture.signal.aborted) commit(result, forcedEndMs)
        } catch {
          if (!capture.signal.aborted) send({ type: 'notice', message: 'A speech segment could not be checked.' })
        }
        waiting -= turn.length
      }
    } finally {
      handling = false
      releasePausedClaims()
      if (stopped) clearContext()
      doneWhenSettled()
    }
  }

  function flush(forcedEndMs) {
    if (!pending.length) return
    turns.push({ turn: pending, draft: preview?.result, forcedEndMs })
    pending = []
    preview = undefined
    void drain()
  }

  function previewTurn() {
    // Earlier turns must finish first so this call has all of their context.
    if (handling || preview) return
    const draft = { controller: new AbortController(), selecting: false }
    preview = draft
    const signal = AbortSignal.any([draft.controller.signal, capture.signal])
    draft.result = selectTurn(pending, signal, draft).then(result => {
      if (preview === draft) {
        draft.selecting = false
        const quiet = receivedFrames * frameMs - pending.at(-1).endMs
        if (result.selection?.ready || quiet >= pauseMs) flush()
      }
      return result
    })
  }

  function transcribe(segment) {
    if (segment.missing && !handling && !pending.length && !unfinished) return
    if (segment.missing || waiting >= maxTranscriptsWaiting) {
      if (!segment.missing) send({ type: 'notice', message: 'Some speech was skipped while transcription caught up.' })
      flush(pending.at(-1)?.endMs)
      // Process the break in speech order, including when a selection is in flight.
      if (turns.at(-1)?.gapAtMs === undefined) turns.push({ gapAtMs: segment.atMs, short: segment.missing })
      else if (!segment.missing) turns.at(-1).short = false
      void drain()
      return
    }
    if (!hasAllowance('audio', segment.durationMs)) return

    const transcript = provider.transcribe(segment.wav,
      AbortSignal.any([capture.signal, AbortSignal.timeout(transcriptionTimeout)]))
      .catch(() => {
        if (!capture.signal.aborted) send({ type: 'notice', message: 'A speech segment could not be transcribed.' })
        return ''
      })
    waiting++
    pending.push({ transcript, atMs: segment.atMs, endMs: segment.endMs })
    // Bound latency for continuous speakers and let the selector carry an unfinished tail.
    if (pending.length >= maxTranscriptsWaiting || segment.endMs - pending[0].atMs >= maxTurnMs) flush(segment.endMs)
  }

  function stop() {
    if (stopped) return
    endCapture()
    const last = speech.finish()
    if (last) transcribe(last)
    flush()
    releasePausedClaims()
    if (!handling) clearContext()
    doneWhenSettled()
  }

  return {
    get startedAt() { return started },
    audio(frame) {
      if (stopped || frame.length !== frameBytes) return
      started ??= Date.now()
      const now = performance.now()
      audioStartedAt ??= now
      const elapsed = ++receivedFrames * frameMs
      if (elapsed > now - audioStartedAt + 3000) {
        send({ type: 'notice', message: 'Audio stopped because it arrived too far ahead of real time.' })
        discard()
        return
      }
      const segment = speech.push(frame)
      if (segment) transcribe(segment)
      if (speech.active && preview) {
        preview.controller.abort()
        preview = undefined
      }
      releasePausedClaims()
      if (!pending.length || speech.active) return
      const quiet = elapsed - pending.at(-1).endMs
      // A slow decision can still be superseded if the speaker resumes.
      if (quiet >= pauseMs && !preview?.selecting) flush()
      else if (quiet >= quietMs) previewTurn()
    },
    stop,
    close
  }
}
