import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { frameBytes, sampleRate, SpeechBuffer } from '../server/audio.js'
import { liveSession, sampleSession } from '../server/session.js'
import { parseEvidence } from '../server/provider.js'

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

test('an unfinished phrase expires and is never researched alone', async t => {
  const parts = ['Attendance grew by', 'The region has 15 towns.']
  const checked = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async current => parts.length ? { claims: [], unfinished: current } : selected(current),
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
})

test('stopping the sample finishes only cards already shown', async (t) => {
  const firstClaim = Promise.withResolvers()
  const done = Promise.withResolvers()
  const events = []
  const result = {
    status: 'supported', explanation: 'Synthetic result', delayMs: 10,
    source: { title: 'U.S. House', url: 'https://www.house.gov/the-house-explained' }
  }
  const sample = sampleSession([
    { atMs: 0, text: 'First claim', result },
    { atMs: 500, text: 'Second claim', result }
  ], event => {
    events.push(event.type)
    if (event.type === 'claim') firstClaim.resolve()
    if (event.type === 'done') done.resolve()
  })
  t.after(() => sample.close())
  await firstClaim.promise
  sample.stop()
  await done.promise
  assert.deepEqual(events, ['claim', 'stopped', 'result', 'done'])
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
