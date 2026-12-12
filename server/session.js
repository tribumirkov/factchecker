import { SpeechBuffer, frameBytes, frameMs, pauseMs, quietMs } from './audio.js'
import { endsInPause, excerptStart } from './provider.js'

const transcriptionTimeout = 12000
const researchTimeout = 35000
const maxTurnMs = 12000
const maxTranscriptsWaiting = 3
const maxResearchInFlight = 5
const maxClaims = 300

// The last assertion can include other claims with shared or nested quotes.
function locateClaims(text, selection, atLimit) {
  const spans = selection.claims.flatMap(claim => {
    const offset = excerptStart(text, claim)
    if (offset < 0 || !claim.excerpt.trim()) return []
    const start = offset + claim.excerpt.search(/\S/u)
    return [{ claim, start, end: start + claim.excerpt.trim().length }]
  }).sort((a, b) => a.start - b.start)
  let split = text.length
  if (atLimit && !selection.unfinished) {
    // First group overlapping quotes. Then carry their uncommitted sentence
    // so a short excerpt cannot split off a qualification, range or prefix.
    for (let i = spans.length - 1; i >= 0; i--) {
      const { claim, start, end } = spans[i]
      const final = end > spans.at(-1).start
      if (end > split || (final && (claim.paused === true || /^[\p{P}\s]*$/u.test(text.slice(end))))) {
        split = start
      }
    }
    if (split < text.length) {
      const previousEnd = Math.max(0, ...spans.filter(span => span.end <= split).map(span => span.end))
      // Keep the uncommitted context since the last question. A period can
      // be part of a name, geographic qualifier (U.S.) or decimal number.
      const gap = text.slice(previousEnd, split)
      const context = gap.split(/[?؟？!！。]/u).at(-1)
      split -= context.replace(/^\s*(?:—|…|\.\.\.)?\s*/u, '').length
    }
  }
  return { spans, split }
}

export function liveSession(provider, send, debit) {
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
  let queuedCheck
  let claimNumber = 0
  let previous = ''
  let unfinished
  let preview
  let receivedFrames = 0
  let audioStartedAt

  const captureExpiry = setTimeout(() => {
    send({ type: 'notice', message: 'This listening session reached its time limit.' })
    discard()
  }, 60 * 60 * 1000)

  function clearContext() {
    preview = undefined
    previous = ''
    unfinished = undefined
  }

  function doneWhenSettled() {
    if (!done && stopped && !handling && inFlight === 0) {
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
    if (queuedCheck && !research.signal.aborted) {
      send({
        type: 'result', id: queuedCheck.id, status: 'unavailable', sources: [],
        explanation: 'This check could not start before the session limit.'
      })
    }
    queuedCheck = undefined
    turns.length = 0
    pending = []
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
    discard()
    return false
  }

  function check({ claim, excerpt }, atMs) {
    if (claimNumber >= maxClaims) {
      send({ type: 'notice', message: 'This session reached its claim limit.' })
      discard()
      return
    }

    const key = claim.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()
    if (!key || seen.has(key)) return
    if (inFlight < maxResearchInFlight && !hasAllowance('research', 1)) return
    seen.add(key)
    const id = String(++claimNumber)
    send({ type: 'claim', id, excerpt, atMs })
    const request = { id, key, claim, deadline: AbortSignal.timeout(researchTimeout) }
    if (inFlight >= maxResearchInFlight) {
      // A reselection can yield three held and three new assertions at once.
      if (!queuedCheck) {
        queuedCheck = request
        request.deadline.addEventListener('abort', () => {
          if (queuedCheck !== request) return
          queuedCheck = undefined
          seen.delete(key)
          send({ type: 'result', id, status: 'unavailable', sources: [], explanation: 'The source check took too long.' })
        }, { once: true })
        return
      }
      seen.delete(key)
      send({
        type: 'result', id, status: 'unavailable', sources: [],
        explanation: 'Too many checks were in progress. This check could not start.'
      })
      return
    }

    startResearch(request)
  }

  function startResearch({ id, key, claim, deadline }) {
    inFlight++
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
        if (queuedCheck && !capture.signal.aborted && hasAllowance('research', 1)) {
          const next = queuedCheck
          queuedCheck = undefined
          startResearch(next)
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
      const held = unfinished?.checks?.length ? {
        length: parts.slice(0, unfinished.parts.length).map(part => part.text).join(' ').length,
        excerpts: unfinished.checks.map(({ claim }) => claim.excerpt)
      } : undefined
      const selection = await provider.select(current, previous,
        AbortSignal.any([signal, AbortSignal.timeout(8000)]), held)
      return { current, parts, selection }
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

  function commit({ current, parts, selection, failed }, forcedEndMs) {
    if (failed) send({ type: 'notice', message: 'A speech segment could not be checked.' })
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
      unfinished = { text: current.slice(split), parts: tail }
      if (!selection.unfinished) {
        unfinished.checks = []
        unfinished.endMs = forcedEndMs
        // Even a ready assertion can end mid-word at the size limit.
        // Wait for the same minimum quiet as an ordinary preview.
        unfinished.waitMs = selection.ready && !endsInPause(current) ? quietMs : pauseMs
      }
    }
    for (const { claim, start } of spans) {
      if (capture.signal.aborted) break
      const atMs = parts[position(start).i].atMs
      if (start >= split) unfinished.checks.push({ claim, atMs })
      else check(claim, atMs)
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
    audio(frame) {
      if (stopped || frame.length !== frameBytes) return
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
    close() {
      research.abort()
      discard()
      seen.clear()
    }
  }
}
