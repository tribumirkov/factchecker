import { SpeechBuffer, frameBytes, frameMs, normalizeWav, pauseMs, quietMs } from './audio.js'
import { Conversation } from './context.js'
import { claimKey, endsInPause, excerptStart, ProviderError } from './provider.js'

const transcriptionTimeout = 12000
const selectionTimeouts = [8000, 4000]
const researchTimeout = 35000
const captureLimit = 60 * 60 * 1000
const maxTurnMs = 12000
const maxTranscriptsWaiting = 3
const maxResearchInFlight = 5
const maxClaims = 300

const selectionNotices = {
  timeout: 'Finding claims took too long.',
  temporary: 'The claim service didn’t respond.',
  limited: 'The claim service reached a usage limit. Please try again later.',
  unavailable: 'The claim service is unavailable. Please try again later.',
  refused: 'The claim service declined to process this sentence.',
  failed: 'Couldn’t identify claims in part of the speech.'
}
const retryable = new Set(['temporary', 'invalid', 'timeout'])
const hasWords = text => typeof text === 'string' && /[\p{L}\p{N}]/u.test(text)

const words = new Intl.Segmenter(undefined, { granularity: 'word' })

function inSpeechOrder(text, claims, limit) {
  if (!claims.length) return []
  // Never start or end inside a word or quantity, including its sign and percentage.
  const boundaries = new Set([text.length])
  for (const { index } of words.segment(text)) boundaries.add(index)
  const numbers = /(?:[+−<>≤≥=\p{Sc}-]{1,3}\s*)?[.,٫]?\p{N}+(?:[.,:/’'٫٬\u00a0\u202f]\p{N}+)*(?:\s*[%‰٪])?/gu
  for (const { 0: number, index } of text.matchAll(numbers)) {
    for (let i = 1; i < number.length; i++) boundaries.delete(index + i)
  }
  // Three new claims, one held assertion and at most one paused repetition. Try each order, placing each quote at its first free occurrence.
  // Prefer the selector's order on ties, but keep the largest set of non-overlapping quotes.
  function place(remaining, cursor) {
    let best = []
    for (const claim of remaining) {
      const { excerpt } = claim
      const fixed = claim.occurrence !== undefined || claim.paused
      let start = fixed ? excerptStart(text, claim) : text.indexOf(excerpt, cursor)
      while (start >= 0 && (!boundaries.has(start) || !boundaries.has(start + excerpt.length))) {
        if (fixed) break
        start = text.indexOf(excerpt, start + 1)
      }
      if (start < cursor || !boundaries.has(start) || !boundaries.has(start + excerpt.length)) continue
      const firstWord = excerpt.search(/[^\p{P}\s]/u)
      if (firstWord < 0) continue
      const rest = place(remaining.filter(other => other !== claim), start + excerpt.length)
      if (rest.length + 1 > best.length) best = [{ claim, start, spoken: start + firstWord }, ...rest]
      if (best.length === remaining.length) break
    }
    return best
  }
  return place(claims.slice(0, limit), 0)
}

export function liveSession(provider, send, debit, connected = () => true, onActivity = () => {}, onProgress) {
  const speech = new SpeechBuffer()
  const capture = new AbortController()
  const research = new AbortController()
  const turns = []
  const seen = new Set()
  const issued = new Map()
  let pending = []
  let waiting = 0
  let handling = false
  let stopped = false
  let done = false
  let inFlight = 0
  let claimNumber = 0
  const conversation = new Conversation()
  let unfinished
  let preview
  let receivedFrames = 0
  let audioStartedAt
  let started
  let latestAudio = -1
  let wordCount = 0
  let passages = 0

  // Only aggregate counts go to the listener. Stop sending them once a card is visible.
  function progress() {
    if (claimNumber || capture.signal.aborted) return
    onProgress?.({ seconds: Math.floor(receivedFrames * frameMs / 1000), wordCount, passages })
  }

  // Only the latest clip describes what is happening at the microphone. Never
  // send audio or unselected transcript text in these transient updates.
  function activity(atMs, stage) {
    if (stopped || atMs < latestAudio) return
    latestAudio = atMs
    onActivity(stage)
  }

  const captureExpiry = setTimeout(() => {
    send({ type: 'notice', message: 'This listening session reached its time limit.' })
    discard()
  }, captureLimit)

  function clearContext() {
    preview = undefined
    conversation.clear()
    unfinished = undefined
    issued.clear()
    seen.clear()
  }

  function doneWhenSettled() {
    if (!done && stopped && !handling && inFlight === 0) {
      done = true
      send(capture.signal.aborted ? { type: 'done', interrupted: true } : { type: 'done' })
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
    turns.length = 0
    pending = []
    doneWhenSettled()
  }

  function close() {
    research.abort()
    discard()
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

  function check({ claim, excerpt, followUpTo, context = [] }, atMs) {
    if (claimNumber >= maxClaims) {
      send({ type: 'notice', message: 'This session reached its claim limit.' })
      discard()
      return
    }

    const key = claimKey(claim)
    if (!key || seen.has(key)) return
    if (inFlight < maxResearchInFlight && !hasAllowance('research', 1)) return
    const id = String(++claimNumber)
    const card = { type: 'claim', id, excerpt, atMs }
    // Keep retries tied to the same interpretation even if only a fragment is repeated.
    const retry = issued.get(key)
    const parent = followUpTo && Array.from(issued.values()).find(item => item.id === followUpTo)
    const scope = { ...retry?.scope, excerpt }
    if (context.length && !scope.context) scope.context = context
    if (parent) scope.priorClaim = parent.claim
    if (scope.priorClaim) card.followUp = claim
    else if (scope.context && excerpt !== claim) card.interpretation = claim
    send(card)
    issued.set(key, { id, claim, excerpt, scope })
    if (inFlight >= maxResearchInFlight) {
      send({
        type: 'result', id, status: 'unavailable', sources: [],
        explanation: 'Too many checks were in progress. This check could not start.'
      })
      return
    }

    seen.add(key)
    inFlight++
    const deadline = AbortSignal.timeout(researchTimeout)
    const heardOn = new Date(started + atMs).toISOString().slice(0, 10)
    provider.verify(claim, AbortSignal.any([research.signal, deadline]), heardOn, scope)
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

  // Retry only selection, before any card or search exists. Reuse the same transcript
  // and context. Resumed speech can cancel either attempt on a provisional turn.
  async function selectClaims(current, signal, cards, held) {
    const previous = conversation.before(current)
    let failed
    for (const timeout of selectionTimeouts) {
      if (signal.aborted) return {}
      if (failed && !connected()) {
        close()
        return {}
      }
      const deadline = AbortSignal.timeout(timeout)
      try {
        const result = await provider.select(current, previous,
          AbortSignal.any([signal, deadline]), cards, held, failed === 'invalid')
        return { result }
      } catch (error) {
        if (signal.aborted) return {}
        if (deadline.aborted) failed = 'timeout'
        else if (error instanceof ProviderError) failed = error.kind
        else if (error instanceof SyntaxError) failed = 'invalid'
        else failed = 'failed'
        if (!retryable.has(failed)) break
      }
    }
    return { failed }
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
    // Leave the split to drain. A provisional turn can still be cancelled by more speech.
    const gap = texts.findIndex(text => !hasWords(text))
    if (gap !== -1) return { gap, stage: texts[gap] === null ? 'transcriptionFailed' : 'unheard' }
    const parts = texts.map((text, index) => ({ text, atMs: turn[index].atMs }))
    if (unfinished) parts.unshift(...unfinished.parts.map(part => ({ ...part })))
    // Each clip is punctuated in isolation. Drop a clip-final full stop at a join
    // so the selector can hear a continuation. Preserve initials like U.S. and questions.
    for (const part of parts.slice(0, -1)) {
      part.text = part.text.replace(/([\p{L}\p{N}]{2,})[.。]$/u, '$1')
    }
    const current = parts.map(part => part.text).join(' ')
    const atMs = turn.at(-1).atMs
    try {
      if (draft) draft.selecting = true
      activity(atMs, 'selecting')
      const cards = Array.from(issued, ([key, { id, claim, excerpt }]) =>
        seen.has(key) ? { id, claim } : { id, claim, excerpt, retryable: true })
      let held
      if (unfinished?.slot) {
        const length = parts.slice(0, unfinished.parts.length).map(part => part.text).join(' ').length
        const { start, end } = unfinished.slot
        held = { length, start, end: Math.min(end, length) }
      }
      const { result, failed } = await selectClaims(current, signal, cards, held)
      if (!result) return { current, failed, parts }
      const { claims, repeat, ready, background, unfinished: tail } = result
      const candidates = repeat ? [...claims, repeat] : claims
      const spans = inSpeechOrder(current.slice(0, current.length - tail.length), candidates,
        3 + Number(Boolean(held)) + Number(Boolean(repeat)))
      const selection = { spans, background, unfinished: tail, ready: ready && spans.length > 0 && spans.length === candidates.length }
      return { current, parts, selection, held }
    } catch {
      return { current, parts, failed: 'failed' }
    }
  }

  function breakContext() {
    unfinished = undefined
    issued.clear()
    conversation.clear()
    conversation.add('[missing audio]')
  }

  // At a clip limit the selector may already have a complete claim even though
  // the speaker has paused. Reuse it after quiet or Stop. Resumed speech instead
  // takes the usual path through selectTurn with the exact carried suffix.
  function releasePausedClaims(nextAtMs) {
    if (!unfinished?.check) return
    if (nextAtMs === undefined) {
      if (handling) return
      nextAtMs = pending[0]?.atMs ?? speech.activeSinceMs ?? (stopped ? Infinity : receivedFrames * frameMs)
    }
    if (nextAtMs - unfinished.endMs < unfinished.waitMs) return
    const { check: { claim, atMs }, text, background, parts } = unfinished
    unfinished = undefined
    conversation.add(text, background)
    if (!capture.signal.aborted) {
      check(claim, atMs)
      activity(parts.at(-1).atMs, 'listening')
    }
  }

  function commit({ current, parts, selection, failed, held }, forcedEndMs) {
    if (failed) {
      activity(parts.at(-1).atMs, 'listening')
      // Skip an unmatched quote quietly once the selector has retried.
      if (selectionNotices[failed]) {
        const hint = retryable.has(failed) && !stopped ? ' Please repeat the sentence.' : ''
        send({ type: 'notice', message: selectionNotices[failed] + hint })
      }
    }
    unfinished = undefined
    if (!selection) {
      conversation.add(current.trimEnd())
      return
    }
    const { spans } = selection
    passages++
    let split = current.length - selection.unfinished.length
    const last = spans.at(-1)
    // Only the final independent assertion can be qualified by resumed
    // speech. Preserve its uncommitted context, including location and units.
    if (forcedEndMs !== undefined && !selection.unfinished && last) {
      const after = current.slice(last.start + last.claim.excerpt.length)
      if (last.claim.paused || /^[\p{P}\s]*$/u.test(after)) {
        const prior = spans.at(-2)
        const boundary = prior ? prior.start + prior.claim.excerpt.length : 0
        const prefix = current.slice(boundary, last.start).split(/[?؟？!！。]/u).at(-1)
        split = last.start - prefix.replace(/^\s*(?:—|…|\.\.\.)?\s*/u, '').length
      }
    }
    conversation.add(current.slice(0, split).trimEnd(), selection.background)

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
      unfinished = { text: current.slice(split), parts: tail, background: selection.background }
      if (selection.unfinished && held?.end > split) {
        // A missing qualifier reopens a claim. Retain its slot but never
        // release the earlier, incomplete reading for research.
        unfinished.slot = { start: Math.max(0, held.start - split), end: held.end - split }
      }
    }
    const before = claimNumber
    for (const { claim, start, spoken } of spans) {
      if (capture.signal.aborted) break
      const atMs = parts[position(spoken).i].atMs
      if (start < split) check(claim, atMs)
      else {
        unfinished.check = { claim, atMs }
        unfinished.slot = { start: start - split, end: start - split + claim.excerpt.length }
        unfinished.endMs = forcedEndMs
        unfinished.waitMs = selection.ready !== false && !endsInPause(current) ? quietMs : pauseMs
      }
    }
    activity(parts.at(-1).atMs, unfinished ? 'continuation' : before === claimNumber ? 'noClaim' : 'listening')
    progress()
  }

  // Keep the original timestamps and transcript promises. A gap ends any pending
  // qualification, and speech after it must start with a clean context.
  function splitAtGap(turn, { gap, stage }, forcedEndMs) {
    const before = turn.slice(0, gap)
    const after = turn.slice(gap + 1)
    if (after.length) turns.unshift({ turn: after, forcedEndMs })
    turns.unshift({ gapAtMs: turn[gap].atMs, stage })
    if (before.length) turns.unshift({ turn: before, forcedEndMs: before.at(-1).endMs })
    waiting-- // Only the missing clip has finished. The other clips are still queued.
  }

  async function drain() {
    if (handling) return
    handling = true
    try {
      while (turns.length && !capture.signal.aborted) {
        const { turn, draft, forcedEndMs, gapAtMs, short, stage } = turns.shift()
        if (gapAtMs !== undefined) {
          releasePausedClaims(gapAtMs)
          if (stage) activity(gapAtMs, stage)
          if (short && !unfinished) continue
          if (short && stopped) send({ type: 'notice', message: 'A sound was too short to finish the previous statement.' })
          breakContext()
          continue
        }
        try {
          const result = await (draft ?? selectTurn(turn, capture.signal))
          if (capture.signal.aborted) break
          if (result.gap !== undefined) {
            splitAtGap(turn, result, forcedEndMs)
            continue
          }
          commit(result, forcedEndMs)
        } catch {
          if (!capture.signal.aborted) send({ type: 'notice', message: selectionNotices.failed })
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
        const endMs = pending.at(-1).endMs
        const quiet = receivedFrames * frameMs - endMs
        const selection = result.selection
        if (result.gap === pending.length - 1 || selection?.ready || quiet >= pauseMs) flush()
        else if (selection?.spans.length && (selection.spans.length > 1 || selection.unfinished)) {
          // Earlier facts can go to research now. Reuse the clip-boundary logic
          // to carry only the final claim or incomplete thought into the next turn.
          flush(endMs)
        }
      }
      return result
    })
  }

  async function recognize(segment) {
    const signal = AbortSignal.any([capture.signal, AbortSignal.timeout(transcriptionTimeout)])
    try {
      const audio = segment.soft ? normalizeWav(segment.wav, 16) : segment.wav
      const text = await provider.transcribe(audio, signal)
      if (hasWords(text) || !segment.canRetry || signal.aborted) return text
      // Both attempts share the clip's deadline and queue slot. Recheck connection
      // and provider budget before resubmitting any audio.
      if (!hasAllowance('audio', segment.durationMs)) return ''
      activity(segment.atMs, 'recovering')
      return await provider.transcribe(normalizeWav(segment.wav, segment.soft ? 32 : 4), signal)
    } catch {
      if (stopped && !capture.signal.aborted) send({ type: 'notice', message: 'A speech segment could not be transcribed.' })
      return null
    }
  }

  function transcribe(segment) {
    if (segment.missing) activity(segment.atMs, 'brief')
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

    activity(segment.atMs, 'transcribing')
    const transcript = recognize(segment).then(text => {
      if (!claimNumber && hasWords(text) && !capture.signal.aborted) {
        for (const word of words.segment(text)) if (word.isWordLike) wordCount++
        progress()
      }
      return text
    })
    waiting++
    const part = { transcript, atMs: segment.atMs, endMs: segment.endMs, cut: segment.cut }
    pending.push(part)
    // Bound latency for continuous speakers and let the selector carry an unfinished tail.
    if (pending.length >= maxTranscriptsWaiting || segment.endMs - pending[0].atMs >= maxTurnMs) {
      flush(segment.endMs)
    } else if (segment.cut) {
      // Start on a continuous passage as soon as the transcript arrives. If the next clip
      // has already arrived or a pause started selection, use that work instead.
      void transcript.then(() => {
        if (pending.at(-1) === part && !preview) flush(part.endMs)
      })
    }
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
      const active = speech.active
      const segment = speech.push(frame)
      if (!active && speech.active) activity(speech.activeSinceMs, 'audio')
      if (elapsed % 1000 === 0) progress()
      if (segment) transcribe(segment)
      if (speech.active && preview) {
        // A speaker listing facts can resume faster than selection finishes.
        // Commit the earlier clips and keep just the last possible qualification open.
        if (preview.selecting && (pending.length >= 2 || pending[0].cut)) flush(pending.at(-1).endMs)
        else {
          preview.controller.abort()
          preview = undefined
        }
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
