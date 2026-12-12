import { SpeechBuffer, frameBytes, frameMs, quietMs } from './audio.js'

const transcriptionTimeout = 12000
const researchTimeout = 35000
const pauseMs = 2500
const maxTurnMs = 12000
const maxTranscriptsWaiting = 3
const maxResearchInFlight = 5
const maxClaims = 300

function claimKey(claim) {
  // Tokenize units separately so “5 %” matches “5%”, while €5, $5 and >5 stay distinct.
  const tokens = claim.normalize('NFKC')
    .replace(/[−–—‐‑]/gu, '-')
    .replace(/(?<=[\p{L}\p{N}])-(?=\p{L})/gu, ' ')
    .replace(/\b([A-Z]{2,})-(?=\p{N})/gu, '$1 ')
    .match(/[\p{L}\p{M}]+|[.,٫]?\p{N}+(?:[.,:/’'٫٬]\p{N}+)*|[\p{Sc}\p{Sm}%‰٪-]/gu)
  // Units following a quantity can be case-sensitive, for example Mbps and MBps.
  return tokens?.map((token, i) => i && /\p{N}$/u.test(tokens[i - 1]) ? token : token.toLowerCase()).join(' ')
}

const words = new Intl.Segmenter(undefined, { granularity: 'word' })

function inSpeechOrder(text, claims) {
  if (!claims.length) return []
  // Never start or end inside a word or quantity, including its sign and percentage.
  const boundaries = new Set([text.length])
  for (const { index } of words.segment(text)) boundaries.add(index)
  const numbers = /(?:[+−<>≤≥=\p{Sc}-]{1,3}\s*)?[.,٫]?\p{N}+(?:[.,:/’'٫٬\u00a0\u202f]\p{N}+)*(?:\s*[%‰٪])?/gu
  for (const { 0: number, index } of text.matchAll(numbers)) {
    for (let i = 1; i < number.length; i++) boundaries.delete(index + i)
  }
  // At most three claims. Try each order, placing each quote at its first free occurrence.
  // Prefer the selector's order on ties, but keep the largest set of non-overlapping quotes.
  function place(remaining, cursor) {
    let best = []
    for (const claim of remaining) {
      const { excerpt } = claim
      let start = text.indexOf(excerpt, cursor)
      while (start >= 0 && (!boundaries.has(start) || !boundaries.has(start + excerpt.length))) {
        start = text.indexOf(excerpt, start + 1)
      }
      if (start < 0) continue
      const rest = place(remaining.filter(other => other !== claim), start + excerpt.length)
      if (rest.length + 1 > best.length) best = [{ claim, start }, ...rest]
      if (best.length === remaining.length) break
    }
    return best
  }
  return place(claims.slice(0, 3), 0)
}

export function liveSession(provider, send, debit) {
  const speech = new SpeechBuffer()
  const capture = new AbortController()
  const research = new AbortController()
  const turns = []
  // Deduplicate searches across the talk. Only cards since the last gap can be qualified.
  const seen = new Set()
  const issued = new Map()
  let pending = []
  let waiting = 0
  let handling = false
  let stopped = false
  let done = false
  let inFlight = 0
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
    seen.clear()
    issued.clear()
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

  function check({ claim, excerpt, followUpTo }, atMs) {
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
    // A retry can repeat just the fragment, without a new correction or parent ID.
    if (followUpTo || issued.get(key)?.isFollowUp) card.followUp = claim
    send(card)
    issued.set(key, { id, claim, excerpt, isFollowUp: Boolean(card.followUp) })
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

  // A provisional selection can be superseded by more speech. Only drain commits
  // a selection to this session's transcript and starts evidence searches.
  async function selectTurn(turn, signal, draft) {
    const texts = await Promise.all(turn.map(part => part.transcript))
    if (signal.aborted) return {}
    const parts = texts.map((text, index) => ({ text: text || '[missing audio]', atMs: turn[index].atMs }))
    if (unfinished) parts.unshift({ ...unfinished })
    // Each clip is punctuated in isolation. Drop a clip-final full stop at a join
    // so the selector can hear a continuation. Preserve initials like U.S. and questions.
    for (const part of parts.slice(0, -1)) {
      part.text = part.text.replace(/([\p{L}\p{N}]{2,})[.。]$/u, '$1')
    }
    const current = parts.map(part => part.text).join(' ')
    // A missing span could change the meaning of either side of the gap.
    if (texts.some(text => !text)) return { current, gap: true }
    try {
      if (draft) draft.selecting = true
      const cards = Array.from(issued, ([key, { id, claim, excerpt }]) =>
        seen.has(key) ? { id, claim } : { id, claim, excerpt, retryable: true })
      const { claims, ready, unfinished: tail } = await provider.select(current, previous,
        AbortSignal.any([signal, AbortSignal.timeout(8000)]), cards)
      const spans = inSpeechOrder(current.slice(0, current.length - tail.length), claims)
      const selection = { spans, unfinished: tail, ready: ready && spans.length > 0 && spans.length === claims.length }
      return { current, parts, selection }
    } catch {
      return { current, failed: true }
    }
  }

  function commit({ current, parts, selection, failed, gap }) {
    if (gap) issued.clear()
    if (failed) send({ type: 'notice', message: 'A speech segment could not be checked.' })
    const split = current.length - (selection?.unfinished.length ?? 0)
    const transcript = current.slice(0, split).trimEnd()
    if (transcript) previous = previous ? previous + '\n' + transcript : transcript
    unfinished = undefined
    if (!selection) return

    // A turn may contain several separate claims. Date each at its first spoken part.
    function heardAt(index) {
      for (const part of parts) {
        if (index < part.text.length) return part.atMs
        index -= part.text.length + 1
      }
      return parts[0].atMs
    }

    if (selection.unfinished) unfinished = { text: selection.unfinished, atMs: heardAt(split) }
    for (const { claim, start } of selection.spans) {
      if (capture.signal.aborted) break
      check(claim, heardAt(start))
    }
  }

  async function drain() {
    if (handling) return
    handling = true
    try {
      while (turns.length && !capture.signal.aborted) {
        const { turn, draft, gap } = turns.shift()
        if (gap) {
          commit({ current: '[missing audio]', gap: true })
          continue
        }
        try {
          const result = await (draft ?? selectTurn(turn, capture.signal))
          if (!capture.signal.aborted) commit(result)
        } catch {
          if (!capture.signal.aborted) send({ type: 'notice', message: 'A speech segment could not be checked.' })
        }
        waiting -= turn.length
      }
    } finally {
      handling = false
      if (stopped) clearContext()
      doneWhenSettled()
    }
  }

  function flush() {
    if (!pending.length) return
    turns.push({ turn: pending, draft: preview?.result })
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
    if (waiting >= maxTranscriptsWaiting) {
      send({ type: 'notice', message: 'Some speech was skipped while transcription caught up.' })
      flush()
      // Apply the break after queued speech, before the next accepted segment.
      if (!turns.at(-1)?.gap) turns.push({ gap: true })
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
    if (pending.length >= maxTranscriptsWaiting || segment.endMs - pending[0].atMs >= maxTurnMs) flush()
  }

  function stop() {
    if (stopped) return
    endCapture()
    const last = speech.finish()
    if (last) transcribe(last)
    flush()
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
    }
  }
}
