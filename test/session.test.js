import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { frameBytes, sampleRate, SpeechBuffer } from '../server/audio.js'
import { liveSession } from '../server/session.js'
import { openAIProvider, parseEvidence } from '../server/provider.js'

const quiet = Buffer.alloc(frameBytes)
const voice = Buffer.alloc(frameBytes)
for (let index = 0; index < voice.length; index += 2) voice.writeInt16LE(1100, index)

function microphone(t, session) {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  return (voiced, silent) => {
    for (let frame = 0; frame < voiced + silent; frame++) {
      session.audio(frame < voiced ? voice : quiet)
      now += 100
    }
  }
}

const selected = text => ({ claims: [{ excerpt: text, claim: text }], unfinished: '' })
const evidence = { status: 'unclear', explanation: 'Synthetic result', sources: [] }

async function playTurns(t, parts, { select = selected, verify = () => evidence } = {}) {
  const events = []
  const checked = []
  const contexts = []
  let index = 0
  const session = liveSession({
    transcribe: async () => parts[index++],
    select: async (text, _previous, _signal, issued) => {
      contexts.push(issued)
      return select(text)
    },
    verify: async claim => { checked.push(claim); return verify(claim) }
  }, event => events.push(event))
  t.after(() => session.close())
  const speak = microphone(t, session)
  for (let i = 0; i < parts.length; i++) {
    speak(9, 25)
    await setImmediate()
  }
  return { events, checked, contexts }
}

test('duplicate detection preserves numeric corrections and ignores word hyphenation', async t => {
  const amounts = ['$5', '€5', '€ 5', '<5%', '>5%', '> 5 %', '−5%', '-5%', '+5%', '5‰', '3–5%', '3-5%', '.5%', '5%']
  const fee = amount => 'The fee was ' + amount + '.'
  const { checked } = await playTurns(t, [
    ...amounts.map(fee), 'State-owned firms grew.', 'State owned firms grew.', 'The 10-year rate rose.', 'The 10 year rate rose.',
    '气温是5°C。', '气温是-5°C。', 'Bandwidth is 100Mbps.', 'Bandwidth is 100 MBps.',
    'COVID-19 cases fell.', 'COVID 19 cases fell.'
  ])
  assert.deepEqual(checked, [
    ...['$5', '€5', '<5%', '>5%', '−5%', '+5%', '5‰', '3–5%', '.5%', '5%'].map(fee),
    'State-owned firms grew.', 'The 10-year rate rose.', '气温是5°C。', '气温是-5°C。',
    'Bandwidth is 100Mbps.', 'Bandwidth is 100 MBps.', 'COVID-19 cases fell.'
  ])
})

test('a successful retry of a failed follow-up still displays the full assertion', async t => {
  const original = 'Fares rose.'
  const detail = 'By 12% in 2024.'
  const claim = 'Fares rose by 12% in 2024.'
  let failed = false
  const { events } = await playTurns(t, [original, detail, detail], {
    select: text => text === original ? selected(text)
      : { unfinished: '', claims: [{ excerpt: detail, claim, followUpTo: failed ? '' : '1' }] },
    verify(text) {
      if (text === claim && !failed) {
        failed = true
        throw new Error('Temporary outage')
      }
      return evidence
    }
  })
  assert.equal(events[3].status, 'unavailable')
  assert.equal(events[4].excerpt, detail)
  assert.equal(events[4].followUp, claim)
  assert.equal(events[5].status, 'unclear')
})

test('a short correction uses its own occurrence after a similar figure in another clip', async t => {
  const first = 'Fares rose.'
  const turnout = 'What about 2.5%, 1,005%, .5% or -5%? Turnout fell by 15%.'
  const schools = 'Two schools opened'
  const clips = [first, turnout, schools, 'And the fare hike? 5%.']
  const events = []
  const session = liveSession({
    transcribe: async () => clips.shift(),
    select: async text => text === first ? selected(text) : { unfinished: '', claims: [
      { excerpt: '5%', claim: 'Fares rose by 5%.', followUpTo: '1' },
      { excerpt: 'Turnout fell by 15%.', claim: 'Turnout fell by 15%.' },
      { excerpt: schools, claim: schools }
    ] },
    verify: async () => evidence
  }, event => events.push(event))
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(9, 25)
  await setImmediate()
  speak(9, 10)
  speak(9, 10)
  speak(9, 10)
  await setImmediate()
  assert.deepEqual(events.filter(e => e.type === 'claim').map(e => [e.excerpt, e.atMs]), [
    [first, 0], ['Turnout fell by 15%.', 3400], [schools, 5300], ['5%', 7200]
  ])
})

test('an accepted excerpt may include the space before an unfinished suffix', async t => {
  const { checked } = await playTurns(t, ['Fares rose. Costs fell by'], {
    select: () => ({ unfinished: 'Costs fell by', claims: [{ excerpt: 'Fares rose. ', claim: 'Fares rose.' }] })
  })
  assert.deepEqual(checked, ['Fares rose.'])
})

test('a later longer quote cannot displace an earlier independent assertion', async t => {
  const { checked } = await playTurns(t, ['GDP rose 5% year-over-year. Fares? 5% year-over-year.'], {
    select: () => ({ unfinished: '', claims: [
      { excerpt: '5% year-over-year', claim: 'Fares rose 5% year-over-year.' },
      { excerpt: 'GDP rose 5%', claim: 'GDP rose 5%.' }
    ] })
  })
  assert.deepEqual(checked, ['GDP rose 5%.', 'Fares rose 5% year-over-year.'])
})

test('a partial number cannot release the turn before the next words arrive', async t => {
  const parts = ['Fares rose by 15%.', 'In 2024.']
  const calls = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async text => {
      calls.push(text)
      return { ...selected('5%'), ready: true }
    },
    verify: async () => evidence
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(9, 7)
  await setImmediate()
  speak(9, 25)
  await setImmediate()
  assert.deepEqual(calls, ['Fares rose by 15%.', 'Fares rose by 15%. In 2024.'])
})

test('a quote cannot remove the percentage, comparison or negation from a statement', async t => {
  const { checked } = await playTurns(t, ['By 5%.', 'By 5 %.', '>5.', 'It was illegal.'], {
    select: text => selected(text.includes('legal') ? 'legal.' : text.startsWith('>') ? '5.' : 'By 5')
  })
  assert.deepEqual(checked, [])
})

test('an unavailable card remains a follow-up target and a spoken retry can succeed', async t => {
  const first = 'Fares rose.'
  const detail = 'By 12% in 2024.'
  const qualified = 'Fares rose by 12% in 2024.'
  let attempt = 0
  const { checked, contexts } = await playTurns(t, [first, detail, first, first], {
    select: text => text === detail
      ? { unfinished: '', claims: [{ excerpt: detail, claim: qualified, followUpTo: '1' }] }
      : selected(text),
    verify() {
      if (++attempt === 1) throw new Error('Temporary outage')
      return evidence
    }
  })
  assert.deepEqual(contexts[1], [{ id: '1', claim: first, excerpt: first, retryable: true }])
  assert.deepEqual(checked, [first, qualified, first])
  assert.deepEqual(contexts.at(-1).find(card => card.claim === first), { id: '3', claim: first })
})

test('a transcription gap clears follow-up targets without enabling duplicate research', async t => {
  const first = 'The fare was $5.'
  const { checked, contexts } = await playTurns(t, [first, '', first, 'There were 20 stops.'])
  assert.deepEqual(contexts, [[], [], []])
  assert.deepEqual(checked, [first, 'There were 20 stops.'])
})

test('skipped audio breaks context after the queued turns have finished', async t => {
  const calls = []
  let clip = 0
  const session = liveSession({
    transcribe: async () => 'Claim ' + (++clip),
    select: async (text, previous, _signal, issued) => {
      calls.push({ previous, issued })
      return selected(text)
    },
    verify: async () => evidence
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  // Fill the three transcript slots and drop one segment before promises settle.
  for (let i = 0; i < 4; i++) speak(9, 25)
  await setImmediate()
  speak(9, 25)
  await setImmediate()
  assert.deepEqual(calls.map(call => call.issued.length), [0, 1, 2, 0])
  assert.equal(calls.at(-1).previous, '[missing audio]')
})

test('a card blocked by busy researchers is available for a later correction', async t => {
  const busy = Promise.withResolvers()
  let clip = 0
  const calls = []
  const session = liveSession({
    transcribe: async () => 'Claim ' + (++clip),
    select: async (text, _previous, _signal, issued) => {
      calls.push(issued)
      return selected(text)
    },
    verify: async () => busy.promise
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  for (let i = 0; i < 6; i++) {
    speak(9, 25)
    await setImmediate()
  }
  busy.resolve(evidence)
  await setImmediate()
  speak(9, 25)
  await setImmediate()
  assert.deepEqual(calls.at(-1).at(-1), { id: '6', claim: 'Claim 6', excerpt: 'Claim 6', retryable: true })
})

test('a late qualifier gets its own check while the first is pending, even after a long pause', async t => {
  const first = 'The local party won the election.'
  const later = '80% in every district.'
  const qualified = 'The local party won the election with 80% in every district.'
  const clips = [first, later, later]
  const original = Promise.withResolvers()
  const requests = []
  const events = []
  const issued = []
  const session = liveSession({
    transcribe: async () => clips.shift(),
    select: async (current, _previous, _signal, cards) => {
      issued.push(cards)
      if (current === first) return selected(first)
      return { ready: true, unfinished: '', claims: [{ excerpt: current, claim: qualified, followUpTo: '1' }] }
    },
    verify: async claim => {
      requests.push(claim)
      return claim === first ? original.promise : { ...evidence, status: 'contradicted' }
    }
  }, event => events.push(event))
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(15, 300)
  await setImmediate()
  assert.deepEqual(events, [{ type: 'claim', id: '1', excerpt: first, atMs: 0 }])
  speak(12, 7)
  await setImmediate()
  speak(12, 25)
  await setImmediate()
  session.stop()
  assert.deepEqual(issued, [
    [], [{ id: '1', claim: first }], [{ id: '1', claim: first }, { id: '2', claim: qualified }]
  ])
  assert.deepEqual(requests, [first, qualified], 'a repeated follow-up must not start another search')
  assert.deepEqual(events[1], { type: 'claim', id: '2', excerpt: later, followUp: qualified, atMs: 31500 })
  assert.deepEqual(events[2], { type: 'result', id: '2', ...evidence, status: 'contradicted' })
  original.resolve({ ...evidence, status: 'supported' })
  await setImmediate()
  assert.deepEqual(events.slice(3), [
    { type: 'stopped' }, { type: 'result', id: '1', ...evidence, status: 'supported' }, { type: 'done' }
  ])
})

test('a correction after a result preserves the original and uses a separate research allowance', async t => {
  const first = 'The annual fee increased by 5.'
  const next = 'The annual fee increased by 5%.'
  const words = 'I meant 5%.'
  const parts = [first, words]
  const events = []
  const charges = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async text => text === first ? selected(text)
      : { unfinished: '', claims: [{ excerpt: text, claim: next, followUpTo: '1' }] },
    verify: async () => evidence
  }, event => events.push(event), kind => { charges.push(kind); return true })
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(10, 28)
  await setImmediate()
  const finished = structuredClone(events)
  speak(8, 0)
  session.stop()
  await setImmediate()
  assert.deepEqual(charges, ['audio', 'research', 'audio', 'research'])
  assert.deepEqual(events.slice(0, 2), finished)
  assert.equal(events[3].followUp, next)
  assert.equal(events[3].excerpt, words)
  assert.deepEqual(events.map(event => event.type), ['claim', 'result', 'stopped', 'claim', 'result', 'done'])
})

test('a ready selection starts research during the short pause and is used only once', async t => {
  const calls = []
  const checks = []
  const session = liveSession({
    transcribe: async () => 'The council has 12 voting members.',
    select: async text => { calls.push(text); return { ...selected(text), ready: true } },
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(15, 7)
  await setImmediate()
  assert.equal(checks.length, 1)
  speak(0, 25)
  session.stop()
  await setImmediate()
  assert.equal(calls.length, 1)
  assert.deepEqual(checks, calls)
})

test('speech resuming during selection invalidates a late ready answer', async t => {
  const draft = Promise.withResolvers()
  const parts = ['The local party won.', '80% in every district.']
  const checks = []
  const signals = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async (text, context, signal) => {
      signals.push(signal)
      return signals.length === 1 ? draft.promise : { ...selected(text), ready: true }
    },
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(13, 9)
  await setImmediate()
  assert.equal(signals.length, 1)
  speak(0, 20) // The decision is still in flight beyond the usual pause.
  speak(4, 0)
  draft.resolve({ ...selected('The local party won.'), ready: true })
  await setImmediate()
  assert.equal(signals[0].aborted, true)
  assert.deepEqual(checks, [])
  speak(8, 7)
  await setImmediate()
  assert.deepEqual(checks, ['The local party won 80% in every district.'])
})

test('selection gets this entire talk across pauses and holds a source until it says something', async t => {
  const intro = 'We are talking about North County.'
  const aside = 'Thank you for coming.'
  const source = 'The regional paper reported yesterday.'
  const detail = 'It opened twelve new schools in 2024.'
  const claim = 'The regional paper reported that North County opened twelve new schools in 2024.'
  const joined = source.slice(0, -1) + ' ' + detail
  const parts = [intro, aside, source, detail, 'Thank you.']
  const calls = []
  const issued = []
  const checks = []
  const events = []
  const provider = {
    transcribe: async () => parts.shift(),
    select: async (current, previous, _signal, cards) => {
      issued.push(cards)
      calls.push({ current, previous })
      if (current === source) return { claims: [], unfinished: source, ready: false }
      if (current === joined && previous.includes(intro)) {
        return { claims: [{ excerpt: current, claim }], unfinished: '', ready: true }
      }
      return { claims: [], unfinished: '', ready: false }
    },
    verify: async text => { checks.push(text); return evidence }
  }
  const session = liveSession(provider, event => events.push(event))
  t.after(() => session.close())
  const speak = microphone(t, session)
  for (const silence of [25, 230, 75]) {
    speak(10, silence)
    await setImmediate()
  }
  assert.deepEqual(checks, [])
  speak(15, 7)
  await setImmediate()
  assert.deepEqual(checks, [claim])
  assert.deepEqual(events[0], { type: 'claim', excerpt: joined, id: '1', atMs: 27500 })
  speak(8, 25)
  await setImmediate()
  assert.deepEqual(calls, [
    { current: intro, previous: '' },
    { current: aside, previous: intro },
    { current: source, previous: [intro, aside].join('\n') },
    { current: joined, previous: [intro, aside].join('\n') },
    { current: 'Thank you.', previous: [intro, aside, joined].join('\n') }
  ])
  session.stop()
  const fresh = liveSession(provider, () => {})
  t.after(() => fresh.close())
  parts.push(aside)
  for (let frame = 0; frame < 5; frame++) fresh.audio(voice)
  fresh.stop()
  await setImmediate()
  assert.deepEqual(calls.at(-1), { current: aside, previous: '' })
  assert.deepEqual(issued.at(-2), [{ id: '1', claim }])
  assert.deepEqual(issued.at(-1), [])
})

test('Stop reuses the pending selection and never researches a bare attribution', async t => {
  const response = Promise.withResolvers()
  let calls = 0
  const events = []
  const source = 'The paper said yesterday.'
  const session = liveSession({
    transcribe: async () => source,
    select: async () => { calls++; return response.promise }
  }, event => events.push(event))
  t.after(() => session.close())
  microphone(t, session)(10, 7)
  await setImmediate()
  assert.equal(calls, 1)
  session.stop()
  assert.deepEqual(events.map(event => event.type), ['stopped'])
  response.resolve({ claims: [], unfinished: source, ready: false })
  await setImmediate()
  assert.equal(calls, 1)
  assert.deepEqual(events.map(event => event.type), ['stopped', 'done'])
})

test('a failed transcription breaks a continuation without losing the rest of the talk', async t => {
  const opening = 'We are discussing the county.'
  const fragment = 'The paper reported'
  const parts = [opening, fragment, '', 'There are 30 districts.']
  const calls = []
  const checks = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async (current, previous) => {
      calls.push({ current, previous })
      if (current === opening) return { claims: [], unfinished: '' }
      if (current === fragment) return { claims: [], unfinished: current }
      return selected(current)
    },
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  for (let count = 0; count < 4; count++) {
    speak(9, 25)
    await setImmediate()
  }
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.at(-1), {
    previous: '[missing audio]', current: 'There are 30 districts.'
  })
  assert.deepEqual(checks, ['There are 30 districts.'])
})

test('a late percentage and scope reach one check, even after the first transcription finishes', async t => {
  const opening = 'The local party won.'
  const qualifier = 'Eighty percent in every district.'
  const parts = [opening, qualifier]
  const requests = []
  const events = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async text => selected(text),
    verify: async claim => { requests.push(claim); return evidence }
  }, event => events.push(event))
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(26, 18)
  await setImmediate()
  assert.equal(parts.length, 1)
  assert.deepEqual(requests, [], 'a short pause must not start research')
  speak(20, 24)
  await setImmediate()
  assert.deepEqual(events, [])
  speak(0, 1)
  await setImmediate()
  const combined = 'The local party won Eighty percent in every district.'
  assert.deepEqual(requests, [combined])
  assert.deepEqual(events[0], { type: 'claim', excerpt: combined, id: '1', atMs: 0 })
  assert.equal(events[1].type, 'result')
})

test('Stop releases capture and finishes the last phrase even with out-of-order transcripts', async t => {
  const opening = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const transcripts = [opening.promise, '80% in every district.']
  const requests = []
  const events = []
  const session = liveSession({
    transcribe: async () => transcripts.shift(),
    select: async text => selected(text),
    verify: async claim => { requests.push(claim); return finish.promise }
  }, event => events.push(event))
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(15, 14)
  speak(12, 0)
  session.stop()
  session.stop()
  speak(4, 25)
  await setImmediate()
  assert.deepEqual(events, [{ type: 'stopped' }])
  assert.equal(transcripts.length, 0)

  opening.resolve('The party won.')
  await setImmediate()
  assert.deepEqual(requests, ['The party won 80% in every district.'])
  assert.deepEqual(events.map(event => event.type), ['stopped', 'claim'])
  finish.resolve(evidence)
  await setImmediate()
  assert.deepEqual(events.map(event => event.type), ['stopped', 'claim', 'result', 'done'])
})

test('only the unfinished thought continues across a longer pause', async t => {
  const complete = 'The district has ten schools.'
  const tail = 'Enrollment grew by'
  const ending = 'twelve percent.'
  const parts = [complete + ' ' + tail, ending]
  const calls = []
  const events = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async (current, context) => {
      calls.push({ current, context })
      return calls.length === 1 ? { ...selected(complete), unfinished: tail } : selected(current)
    },
    verify: async () => evidence
  }, event => events.push(event))
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(16, 40)
  await setImmediate()
  assert.deepEqual(events.map(e => e.type), ['claim', 'result'])
  speak(8, 25)
  await setImmediate()
  assert.deepEqual(calls, [
    { current: complete + ' ' + tail, context: '' },
    { current: tail + ' ' + ending, context: complete }
  ])
  assert.deepEqual(events.filter(e => e.type === 'claim').map(e => e.excerpt), [complete, tail + ' ' + ending])
})

test('the selector can drop an unfinished thought when the subject changes', async t => {
  const parts = ['Attendance grew by', 'The region has 15 towns.']
  const checked = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async current => parts.length ? { claims: [], unfinished: current } : selected('The region has 15 towns.'),
    verify: async claim => { checked.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(6, 65)
  await setImmediate()
  speak(6, 25)
  await setImmediate()
  assert.deepEqual(checked, ['The region has 15 towns.'])
})

test('independent facts in one turn retain separate cards and speech timestamps', async t => {
  const lines = ['There are 30 counties', 'The council has 12 seats.']
  const transcripts = [...lines]
  const events = []
  const session = liveSession({
    transcribe: async () => transcripts.shift(),
    select: async current => ({
      claims: lines.filter(line => current.includes(line)).map(line => ({ excerpt: line, claim: line })),
      unfinished: ''
    }),
    verify: async () => evidence
  }, event => events.push(event))
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(12, 10)
  speak(10, 25)
  await setImmediate()
  assert.deepEqual(events.filter(e => e.type === 'claim').map(e => [e.excerpt, e.atMs]), [
    [lines[0], 0], [lines[1], 2200]
  ])
})

test('a transcription size cut mid-sentence does not trigger a partial check', async t => {
  const parts = ['The annual budget was', 'ten million dollars.']
  const checked = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async current => selected(current),
    verify: async claim => { checked.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(80, 0)
  await setImmediate()
  assert.deepEqual(checked, [])
  speak(10, 25)
  await setImmediate()
  assert.deepEqual(checked, ['The annual budget was ten million dollars.'])
})

test('Stop on silence and closing mid-sentence never start a transcription', () => {
  let calls = 0
  for (const voiced of [false, true]) {
    const session = liveSession({ transcribe: async () => { calls++; return '' } }, () => {})
    if (voiced) {
      for (let i = 0; i < 10; i++) session.audio(voice)
    } else session.stop()
    session.close()
  }
  assert.equal(calls, 0)
})

test('captures a bounded WAV after speech and ignores silence', () => {
  const buffer = new SpeechBuffer()
  for (let index = 0; index < 12; index++) assert.equal(buffer.push(quiet), undefined)
  for (let index = 0; index < 4; index++) assert.equal(buffer.push(voice), undefined)
  for (let index = 0; index < 6; index++) assert.equal(buffer.push(quiet), undefined)
  const segment = buffer.push(quiet)
  assert.equal(segment.atMs, 1200)
  assert.equal(segment.durationMs, 1400)
  assert.equal(segment.wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(segment.wav.readUInt32LE(24), sampleRate)
  assert.equal(segment.wav.readUInt32LE(40), 14 * frameBytes)
  for (let index = 0; index < 79; index++) assert.equal(buffer.push(voice), undefined)
  assert.equal(buffer.push(voice).wav.length, 44 + 80 * frameBytes)
})

test('keeps speech order through transcription and finishes accepted checks after Stop', async (t) => {
  const first = Promise.withResolvers()
  const results = [Promise.withResolvers(), Promise.withResolvers()]
  const initial = 'The first claim'
  const followup = 'The second claim'
  const events = []
  let transcriptions = 0
  const provider = {
    transcribe: async () => [first.promise, followup][transcriptions++],
    select: async (text, context) => {
      assert.equal(context, text === followup ? initial : '')
      return selected(text)
    },
    verify: async claim => results[claim === initial ? 0 : 1].promise
  }

  const session = liveSession(provider, event => events.push(event))
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(4, 25)
  speak(4, 25)
  await setImmediate()
  assert.equal(events.length, 0, 'a faster transcript waits its turn')
  first.resolve(initial)
  await setImmediate()
  assert.deepEqual(events.map(event => event.excerpt), [initial, followup])

  session.stop()
  speak(4, 25)
  results[1].resolve({ status: 'supported', explanation: 'Second check finished first', sources: [] })
  await setImmediate()
  results[0].reject(new Error('Synthetic network failure'))
  await setImmediate()

  assert.equal(transcriptions, 2)
  assert.deepEqual(events.map(({ type, id, status }) => [type, id, status]), [
    ['claim', '1', undefined], ['claim', '2', undefined], ['stopped', undefined, undefined],
    ['result', '2', 'supported'], ['result', '1', 'unavailable'], ['done', undefined, undefined]
  ])
})

test('discards a pending transcript when the connection closes', async (t) => {
  let captureSignal
  const events = []
  const transcript = Promise.withResolvers()
  const session = liveSession({
    transcribe: async (_wav, signal) => {
      captureSignal = signal
      return transcript.promise
    },
    select: async () => assert.fail('A late transcript reached claim selection')
  }, event => events.push(event))
  t.after(() => session.close())
  microphone(t, session)(4, 7)
  session.close()
  assert.equal(captureSignal.aborted, true)
  transcript.resolve('A late result')
  await setImmediate()
  assert.deepEqual(events.map(event => event.type), ['stopped', 'done'])
})

test('exhausted daily research allowance stops capture before a paid check starts', async t => {
  const events = []
  const charges = []
  const session = liveSession({
    transcribe: async () => 'The House has 435 seats.',
    select: async text => selected(text),
    verify: async () => assert.fail('A paid check started after the account reached its limit')
  }, event => events.push(event), (kind, amount) => {
    charges.push([kind, amount])
    return kind === 'audio'
  })
  t.after(() => session.close())
  microphone(t, session)(4, 25)
  await setImmediate()
  assert.deepEqual(charges, [['audio', 1100], ['research', 1]])
  assert.deepEqual(events.map(event => event.type), ['notice', 'stopped', 'done'])
  assert.equal(events.at(-1).interrupted, true)
})

function searchAnswer(text, annotations) {
  return {
    status: 'completed',
    output: [
      { type: 'web_search_call', status: 'completed' },
      { type: 'message', content: [{ type: 'output_text', text, annotations }] }
    ]
  }
}

test('requires a safe, annotated source for a decisive verdict', () => {
  const prefix = 'supported\n📊 The census counted 689,545 residents. '
  const cite = '([census.gov](https://www.census.gov/))'
  const annotation = {
    type: 'url_citation',
    start_index: Array.from(prefix).length,
    end_index: Array.from(prefix + cite).length,
    url: 'https://www.census.gov/',
    title: 'Census Bureau'
  }
  const result = parseEvidence(searchAnswer(prefix + cite, [annotation]))
  assert.equal(result.status, 'supported')
  assert.equal(result.explanation, prefix.split('\n')[1])
  assert.equal(result.sources[0].offset, result.explanation.length)

  const unsafe = parseEvidence(searchAnswer(prefix + cite, [{ ...annotation, url: 'javascript:void(0)' }]))
  assert.equal(unsafe.status, 'unclear')
  assert.deepEqual(unsafe.sources, [])
  assert.throws(() => parseEvidence({ ...searchAnswer(prefix + cite, []), output: [] }), /Web search/)
})

const hesitations = ['... um...', ', um...', ', ah...', ', euh…', '，嗯…', '... um.', '……。', '…”)']
for (const ending of ['continuation', ...hesitations, 'quiet', 'Stop', 'disconnect']) {
  test('a complete claim ending in a pause at the clip limit waits for ' + ending, async t => {
    const tail = '80%' + (hesitations.includes(ending) ? ending : '...')
    const parts = ['The party', 'won', tail, 'of votes in one district.']
    const opening = 'The party won ' + tail
    const continues = ending === 'continuation' || hesitations.includes(ending)
    const checks = []
    const calls = []
    const session = liveSession({
      transcribe: async () => parts.shift(),
      select: async text => {
        calls.push(text)
        const excerpt = text === opening && hesitations.includes(ending) ? 'The party won 80%' : text
        return { claims: [{ excerpt, claim: excerpt, paused: excerpt !== text }], ready: false, unfinished: '' }
      },
      verify: async claim => { checks.push(claim); return evidence }
    }, () => {})
    t.after(() => session.close())
    const speak = microphone(t, session)
    for (let clip = 0; clip < 3; clip++) speak(5, 7)
    await setImmediate()
    assert.deepEqual(calls, [opening])
    assert.deepEqual(checks, [])
    if (continues) speak(10, 0)
    if (ending === 'quiet') {
      speak(0, 17)
      await setImmediate()
      assert.deepEqual(checks, [])
      speak(0, 1)
      await setImmediate()
      assert.deepEqual(checks, [opening])
    }
    if (ending === 'disconnect') session.close()
    else session.stop()
    await setImmediate()
    const joined = ending === '... um.' ? opening.slice(0, -1) : opening
    const expected = continues ? joined + ' of votes in one district.' : opening
    assert.deepEqual(checks, ending === 'disconnect' ? [] : [expected])
  })
}

test('an earlier ellipsis leaves a separate trailing hesitation open to a qualification', async t => {
  const parts = ['Well...', 'the party', 'won, um.', '80% of the vote.']
  const checks = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async current => !current.includes('80%')
      ? { claims: [{ excerpt: 'the party won', claim: 'The party won.', paused: true }], ready: false, unfinished: '' }
      : selected(current),
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  for (let clip = 0; clip < 3; clip++) speak(5, 7)
  await setImmediate()
  assert.deepEqual(checks, [])
  speak(5, 0)
  session.stop()
  await setImmediate()
  assert.deepEqual(checks, ['Well... the party won, um 80% of the vote.'])
})

for (const name of ['Donald', 'McDonald']) {
  test('a question about ' + name + ' cannot take the later paused claim’s timestamp', async t => {
    const parts = ['Is it true ' + name + ' won 80%?', 'Yes,', 'Donald won 80%, um...']
    const cards = []
    const session = liveSession({
      transcribe: async () => parts.shift(),
      select: async () => ({
        claims: [{ excerpt: 'Donald won 80%', claim: 'Donald won 80%', occurrence: 2, paused: true }], unfinished: ''
      }),
      verify: async () => evidence
    }, event => { if (event.type === 'claim') cards.push(event) })
    t.after(() => session.close())
    const speak = microphone(t, session)
    for (let clip = 0; clip < 3; clip++) speak(5, 7)
    await setImmediate()
    assert.deepEqual(cards, [])
    session.stop()
    await setImmediate()
    assert.deepEqual(cards.map(card => card.atMs), [2400])
  })
}

test('a leading space between clips keeps the excerpt and dates the first spoken word', async t => {
  const parts = ['Thank you.', 'Sales grew 10%.']
  const excerpt = ' Sales grew 10%.'
  const cards = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async () => selected(excerpt),
    verify: async () => evidence
  }, event => { if (event.type === 'claim') cards.push(event) })
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(5, 7)
  speak(5, 0)
  session.stop()
  await setImmediate()
  assert.deepEqual(cards, [{ type: 'claim', excerpt, id: '1', atMs: 1200 }])
})

test('a trailing opinion with a repeated substring leaves the preceding claim independent', async t => {
  const parts = ['We know cats are mammals. I', 'wonder if', 'wildcats are mammals...']
  const checks = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async () => selected('cats are mammals.'),
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  for (let clip = 0; clip < 3; clip++) speak(5, 7)
  await setImmediate()
  assert.deepEqual(checks, ['cats are mammals.'])
})

test('overflow also invalidates a paused claim queued behind a slow selection', async t => {
  const parts = ['Thank you.', 'The party won', '80%...']
  const first = Promise.withResolvers()
  const checks = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async text => text === 'Thank you.' ? first.promise : selected(text),
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(5, 25)
  await setImmediate()
  for (let clip = 0; clip < 3; clip++) speak(5, 7)
  first.resolve({ claims: [], unfinished: '' })
  await setImmediate()
  session.stop()
  assert.deepEqual(checks, [])
})

test('a skipped clip breaks a pending continuation before another clip arrives', async t => {
  const parts = ['The party', 'won', '80%...', 'of seats.']
  const first = Promise.withResolvers()
  const checks = []
  const calls = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async (current, previous) => {
      calls.push({ current, previous })
      if (calls.length === 1) return first.promise
      return current.includes('80%') ? selected(current) : { claims: [], unfinished: '' }
    },
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  for (let clip = 0; clip < 3; clip++) speak(5, 7)
  await setImmediate()
  speak(5, 7) // The transcription queue is full.
  first.resolve(selected('The party won 80%...'))
  await setImmediate()
  speak(10, 0)
  session.stop()
  await setImmediate()
  assert.deepEqual(checks, [])
  assert.equal(calls.at(-1).current, 'of seats.')
  assert.match(calls.at(-1).previous, /\[missing audio\]$/u)
})

for (const frames of [80, 160]) {
  test('a clipped word after ' + frames + ' frames invalidates only the adjacent ready assertion', async t => {
    const first = 'France is in Europe.'
    const last = 'Attendance reached ninety.'
    const parts = frames === 80 ? [first + ' ' + last] : [first, last]
    const checks = []
    const session = liveSession({
      transcribe: async () => parts.shift(),
      select: async text => ({
        claims: [first.replace(/\.$/u, ''), last].filter(excerpt => text.includes(excerpt))
          .map(excerpt => ({ excerpt, claim: excerpt, paused: false, occurrence: 1 })),
        ready: true, unfinished: ''
      }),
      verify: async claim => { checks.push(claim); return evidence }
    }, () => {})
    t.after(() => session.close())
    const speak = microphone(t, session)
    speak(frames, 0)
    await setImmediate()
    speak(2, 7)
    await setImmediate()
    session.stop()
    await setImmediate()
    assert.deepEqual(checks, ['France is in Europe'])
  })
}

test('a held assertion leaves space for three independent new checks', async t => {
  const facts = ['A rose', 'B rose', 'C rose', 'D rose', 'E rose']
  const parts = ['Thank you.', facts[0] + '.', facts[1], facts.slice(2).join(' ')]
  const checks = []
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body)
    const { current, heldExcerpt } = JSON.parse(request.input)
    const claims = (heldExcerpt ? facts : [facts[0] + '.']).filter(fact => current.includes(fact))
      .map(excerpt => ({ excerpt, claim: excerpt, paused: false, occurrence: 1 }))
    if (claims.length > 1) {
      assert.equal(heldExcerpt, facts[0])
      assert.match(request.instructions, /up to 4 publicly checkable/)
    }
    const text = JSON.stringify({ claims: claims.map(item => ({ ...item, retry: false, followUpTo: '' })), ready: true, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: openAIProvider('test').select,
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(160, 0)
  await setImmediate()
  speak(160, 0)
  session.stop()
  await setImmediate()
  assert.deepEqual(checks, facts.slice(0, 4))
})

test('a paused repetition keeps its own qualifier across a second forced cut', async t => {
  const excerpt = 'Sales rose...'
  const parts = ['Thank you.', excerpt, 'Again,', excerpt, 'by 5% in 2024.']
  const checks = []
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { current } = JSON.parse(JSON.parse(body).input)
    calls.push(current)
    const claims = current.endsWith('2024.')
      ? [{ excerpt: excerpt + ' by 5% in 2024.', claim: 'Sales rose 5% in 2024.', occurrence: 1, paused: false }]
      : current.split(excerpt).slice(1).map((suffix, index, matches) => ({
        excerpt, claim: 'Sales rose.', occurrence: index + 1, paused: index === matches.length - 1
      }))
    const text = JSON.stringify({
      ready: false, claims: claims.map(item => ({ ...item, followUpTo: '', retry: false })), unfinished: ''
    })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: openAIProvider('test').select,
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  for (let turn = 0; turn < 2; turn++) {
    speak(160, 0)
    await setImmediate()
  }
  speak(5, 0)
  session.stop()
  await setImmediate()
  assert.ok(calls.at(-1).includes(excerpt + ' by 5% in 2024.'))
  assert.deepEqual(checks, ['Sales rose.', 'Sales rose 5% in 2024.'])
})

test('an unfinished qualifier retains its held slot but never releases the weaker assertion', async t => {
  const first = 'Acme sales rose...'
  const fresh = ['A rose.', 'B grew.', 'C fell.']
  const parts = ['Acme sales', 'rose...', 'by', '5%. ' + fresh.join(' ')]
  const checks = []
  const slots = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async (current, _previous, _signal, _issued, held) => {
      slots.push(held && current.slice(held.start, held.end))
      if (current === first) return selected(first)
      if (current.endsWith('by')) return { claims: [], unfinished: current }
      const claims = [first + ' by 5%.', ...fresh].slice(0, 3 + Number(Boolean(held)))
      return { claims: claims.map(excerpt => ({ excerpt, claim: excerpt })), unfinished: '' }
    },
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(160, 0)
  await setImmediate()
  speak(6, 40)
  await setImmediate()
  assert.deepEqual(checks, [])
  speak(6, 0)
  session.stop()
  await setImmediate()
  assert.deepEqual(slots, [undefined, first, first])
  assert.deepEqual(checks, [first + ' by 5%.', ...fresh])
})

test('a separator from an earlier clip stays in the exact quote without changing its date', async t => {
  const parts = ['Bananas are berries...', 'Sales rose today.']
  const excerpt = '... Sales rose today.'
  const events = []
  const dates = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async () => selected(excerpt),
    verify: async (_claim, _signal, heardOn) => { dates.push(heardOn); return evidence }
  }, event => { if (event.type === 'claim') events.push(event) })
  t.after(() => session.close())
  t.mock.method(Date, 'now', () => Date.parse('2026-02-28T23:59:55Z'))
  microphone(t, session)(90, 0)
  session.stop()
  await setImmediate()
  assert.deepEqual(events, [{ type: 'claim', excerpt, id: '1', atMs: 8000 }])
  assert.deepEqual(dates, ['2026-03-01'])
})

test('a short lost word breaks unfinished speech even after several seconds', async t => {
  const parts = ['Sales rose in', 'Virginia.']
  const calls = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async (current, previous) => {
      calls.push({ current, previous })
      return { claims: [], unfinished: current }
    }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(5, 40)
  await setImmediate()
  speak(2, 7)
  speak(5, 0)
  session.stop()
  await setImmediate()
  assert.equal(calls.at(-1).current, 'Virginia.')
  assert.match(calls.at(-1).previous, /\[missing audio\]$/u)
})

for (const ready of [true, false]) {
  test('a short burst after one second affects only a pending continuation, ready=' + ready, async t => {
    const parts = ['Attendance', 'reached ninety' + (ready ? '.' : '...'), 'in May.']
    const calls = []
    const checks = []
    const session = liveSession({
      transcribe: async () => parts.shift(),
      select: async (current, previous) => {
        calls.push({ current, previous })
        return current.includes('ninety') ? { ...selected(current), ready } : { claims: [], unfinished: '' }
      },
      verify: async claim => { checks.push(claim); return evidence }
    }, () => {})
    t.after(() => session.close())
    const speak = microphone(t, session)
    speak(160, 10)
    await setImmediate()
    speak(2, 7)
    speak(5, 0)
    session.stop()
    await setImmediate()
    assert.deepEqual(checks, ready ? ['Attendance reached ninety.'] : [])
    assert.equal(calls.at(-1).current, 'in May.')
    assert.equal(calls.at(-1).previous.includes('[missing audio]'), !ready)
  })
}

test('a short lost qualification prevents checking an unready assertion ending in a period', async t => {
  const checks = []
  const session = liveSession({
    transcribe: async () => 'The party won.',
    select: async text => ({ ...selected(text), ready: false }),
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  microphone(t, session)(81, 7)
  await setImmediate()
  session.stop()
  await setImmediate()
  assert.deepEqual(checks, [])
})

for (const ending of ['Stop', 'continuation']) {
  test('a clipped short word breaks a paused assertion before ' + ending, async t => {
    const calls = []
    const checks = []
    const parts = ['Some lakes', 'look pink. . .', 'in Australia.']
    const session = liveSession({
      transcribe: async () => parts.shift(),
      select: async (current, previous) => {
        calls.push({ current, previous })
        return current.includes('lakes') ? selected(current) : { claims: [], unfinished: '' }
      },
      verify: async claim => { checks.push(claim); return evidence }
    }, () => {})
    t.after(() => session.close())
    const speak = microphone(t, session)
    speak(160, 0)
    await setImmediate()
    assert.deepEqual(checks, [])
    speak(2, 0)
    if (ending === 'continuation') {
      speak(0, 7)
      speak(5, 0)
    }
    session.stop()
    await setImmediate()
    assert.deepEqual(checks, [])
    if (ending === 'continuation') {
      assert.equal(calls.at(-1).current, 'in Australia.')
      assert.match(calls.at(-1).previous, /\[missing audio\]$/u)
    } else assert.equal(calls.length, 1)
  })
}

test('a slow selection honors silence even while later speech is still active', async t => {
  const first = Promise.withResolvers()
  const parts = ['The party', 'won 80%...']
  const checks = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async () => first.promise,
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(80, 0)
  speak(43, 25)
  await setImmediate()
  speak(5, 0)
  first.resolve(selected('The party won 80%...'))
  await setImmediate()
  assert.deepEqual(checks, ['The party won 80%...'])
})

test('a slow selection honors a full pause before a queued missing transcript', async t => {
  const first = Promise.withResolvers()
  const parts = ['The party', 'won 80%...', '']
  const checks = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async () => first.promise,
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(80, 0)
  speak(43, 25)
  await setImmediate()
  speak(5, 0)
  session.stop()
  first.resolve(selected('The party won 80%...'))
  await setImmediate()
  assert.deepEqual(checks, ['The party won 80%...'])
})

test('an indirect observation keeps earlier scope, with a later clarification linked past an aside', async t => {
  const setting = 'Here means Australia.'
  const opening = 'I heard salt lakes can sometimes look pink or red...'
  const ending = 'here.'
  const aside = 'The museum opened in 2002.'
  const correction = 'For the lakes, I meant Western Australia.'
  const scoped = 'Salt lakes can sometimes look pink or red in Australia.'
  const qualified = scoped.replace('Australia', 'Western Australia')
  const parts = [setting, opening, ending, aside, correction]
  const events = []
  const requests = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async (current, previous, _signal, issued) => {
      if (current === setting) return { claims: [], unfinished: '', background: [setting] }
      if (current === opening) return { ...selected(opening), ready: false }
      if (current === aside) return selected(aside)
      if (current === correction) {
        const parent = issued.find(item => item.claim === scoped)
        return { claims: [{ excerpt: current, claim: qualified, followUpTo: parent.id }], unfinished: '' }
      }
      return { claims: [{ excerpt: current, claim: scoped, context: [previous] }], unfinished: '' }
    },
    verify: async (claim, _signal, _date, scope) => { requests.push({ claim, ...scope }); return evidence }
  }, e => { if (e.type === 'claim') events.push(e) })
  t.after(() => session.close())
  const speak = microphone(t, session)
  for (const silence of [25, 10, 25, 25, 25]) {
    speak(9, silence)
    await setImmediate()
  }
  session.stop()
  const combined = opening + ' ' + ending
  assert.deepEqual(requests, [
    { claim: scoped, excerpt: combined, context: [setting] },
    { claim: aside, excerpt: aside },
    { claim: qualified, excerpt: correction, priorClaim: scoped }
  ])
  assert.equal(events[0].interpretation, scoped)
  assert.equal(events[0].excerpt, combined)
  assert.equal(events[1].interpretation, undefined)
  assert.equal(events[2].followUp, qualified)
  assert.equal(events[2].excerpt, correction)
})
