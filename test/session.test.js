import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { frameBytes, sampleRate, SpeechBuffer } from '../server/audio.js'
import { liveSession, socketLifetime } from '../server/session.js'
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
  const checks = []
  const events = []
  const provider = {
    transcribe: async () => parts.shift(),
    select: async (current, previous) => {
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
    previous: opening + '\n' + fragment + ' [missing audio]', current: 'There are 30 districts.'
  })
  assert.deepEqual(checks, ['There are 30 districts.'])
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

for (const prefix of ['', 'Mc']) {
  test('shared excerpts stay at the assertion before a question about ' + prefix + 'Donald', async t => {
    const excerpt = 'Donald won gold and silver...'
    const parts = [excerpt, 'I wonder if', prefix + excerpt]
    const cards = []
    const session = liveSession({
      transcribe: async () => parts.shift(),
      select: async () => ({
        claims: ['Donald won gold.', 'Donald won silver.'].map(claim => ({ excerpt, claim, occurrence: 1, paused: false })),
        unfinished: '', ready: false
      }),
      verify: async () => evidence
    }, event => { if (event.type === 'claim') cards.push(event) })
    t.after(() => session.close())
    const speak = microphone(t, session)
    for (let clip = 0; clip < 3; clip++) speak(5, 7)
    await setImmediate()
    assert.deepEqual(cards.map(card => card.atMs), [0, 0])
  })
}

for (const [opening, excerpts, carry] of [
  ['Imports and exports rose 5%...', ['Imports and exports rose 5%...', 'Imports and exports rose 5%...']],
  ['... France and Belgium both produced 2 million tons...',
    ['France and Belgium both produced 2 million tons...', '... France and Belgium both produced 2 million tons...']],
  ['Paris, which is in France, grew by 3%...', ['which is in France', 'Paris, which is in France, grew by 3%']],
  ['Unemployment fell 5%...', ['employment fell 5%']],
  ['Non-smokers lived longer...', ['smokers lived longer']],
  ['Non‑English-speaking tourists arrived...', ['speaking tourists arrived']],
  ['−5 was the low...', ['5 was the low']],
  ['<5% recovered...', ['5% recovered']],
  ['≥ €12 was paid...', ['12 was paid']],
  ['2/3 voted...', ['3 voted']],
  ['2 / 3 voted...', ['3 voted']],
  ['5–10% recovered...', ['10% recovered']],
  ['5%-10% recovered...', ['10% recovered']],
  ['In the U.S. HIV rates fell 5%...', ['HIV rates fell 5%']],
  ['هل رويترز أعلنت أمس عن 30 حالة؟ ورويترز أعلنت أمس عن 30 حالة، آه…',
    ['رويترز أعلنت أمس عن 30 حالة'], 'ورويترز أعلنت أمس عن 30 حالة، آه…']
]) {
  test('carry the full paused speech for ' + opening, async t => {
    const parts = ['Thank', 'you.', opening, 'in 2021.']
    const checks = []
    const calls = []
    const session = liveSession({
      transcribe: async () => parts.shift(),
      select: async text => {
        calls.push(text)
        if (calls.length > 1) return selected(text.replace(/^Thank you /u, ''))
        return {
          claims: excerpts.map((excerpt, i) => ({ excerpt, claim: 'Check ' + i, paused: i === excerpts.length - 1 })),
          ready: false, unfinished: ''
        }
      },
      verify: async claim => { checks.push(claim); return evidence }
    }, () => {})
    t.after(() => session.close())
    const speak = microphone(t, session)
    for (let clip = 0; clip < 3; clip++) speak(5, 7)
    await setImmediate()
    assert.deepEqual(checks, [])
    speak(10, 0)
    session.stop()
    await setImmediate()
    // At clip joins a stripped full stop can put the greeting in the same
    // sentence. The selector still has all the words to quote the full claim.
    assert.equal(calls.at(-1), (carry ?? 'Thank you ' + opening) + ' in 2021.')
    assert.deepEqual(checks, [(carry ?? opening) + ' in 2021.'])
  })
}

for (const { parts, claims, held, released, times } of [
  {
    parts: ['Thank you.', 'Non-', 'smokers lived longer...'],
    claims: [{ excerpt: 'smokers lived longer', claim: 'Non-smokers lived longer.', paused: true }],
    held: 'Thank you Non- smokers lived longer...', released: 0, times: [2400]
  },
  {
    parts: ['Thank you.', 'Non', '-smokers lived longer...'],
    claims: [{ excerpt: 'smokers lived longer', claim: 'Non-smokers lived longer.', paused: true }],
    held: 'Thank you Non -smokers lived longer...', released: 0, times: [2400]
  },
  {
    parts: ['Thank', 'you.', 'Chile produces copper—Brazil produces coffee...'],
    claims: [
      { excerpt: 'Chile produces copper', claim: 'Chile produces copper.', paused: false },
      { excerpt: 'Brazil produces coffee', claim: 'Brazil produces coffee.', paused: true }
    ],
    held: 'Brazil produces coffee...', released: 1, times: [2400, 2400]
  },
  {
    parts: ['Rome: It grew 5%...', 'Next, Paris:', 'It grew 5%...'],
    claims: [
      { excerpt: 'It grew 5%', occurrence: 1, claim: 'Rome grew 5%.', paused: true },
      { excerpt: 'It grew 5%', occurrence: 2, claim: 'Paris grew 5%.', paused: true }
    ],
    held: 'Next, Paris: It grew 5%...', released: 1, times: [0, 2400]
  },
  {
    parts: ['Imports and exports rose 5%?', 'Yes,', 'Imports and exports rose 5%...'],
    claims: [
      { excerpt: 'Imports and exports rose 5%', occurrence: 2, claim: 'Imports rose 5%.', paused: false },
      { excerpt: 'exports rose 5%', occurrence: 2, claim: 'Exports rose 5%.', paused: true }
    ],
    held: 'Yes, Imports and exports rose 5%...', released: 0, times: [2400, 2400]
  },
  {
    parts: ['Paris,', 'which is in France,', 'grew 5%...'],
    claims: [
      { excerpt: 'Paris, which is in France, grew 5%', claim: 'Paris grew 5%.', paused: true },
      { excerpt: 'which is in France', claim: 'Paris is in France.', paused: false }
    ],
    held: 'Paris, which is in France, grew 5%...', released: 0, times: [0, 1200]
  },
  {
    parts: ['Thank', 'you.', 'Sales grew 5%, ...'],
    claims: [{ excerpt: 'Sales grew 5%', claim: 'Sales grew 5%.' }],
    held: 'Thank you Sales grew 5%, ...', released: 0, times: [2400]
  }
]) {
  test('qualifying ' + held + ' preserves the original clip positions', async t => {
    const cards = []
    const calls = []
    const session = liveSession({
      transcribe: async () => parts.shift(),
      select: async text => {
        calls.push(text)
        if (calls.length === 1) return { claims, unfinished: '', ready: false }
        return { claims: claims.slice(released).map(({ excerpt, claim }) => ({ excerpt, claim: claim + ' In 2021.' })), unfinished: '' }
      },
      verify: async () => evidence
    }, event => { if (event.type === 'claim') cards.push(event) })
    t.after(() => session.close())
    const speak = microphone(t, session)
    for (let clip = 0; clip < 3; clip++) speak(5, 7)
    await setImmediate()
    assert.equal(cards.length, released)
    parts.push('in 2021.')
    speak(10, 0)
    session.stop()
    await setImmediate()
    assert.equal(calls.at(-1), held + ' in 2021.')
    assert.deepEqual(cards.map(card => card.atMs), times)
  })
}

test('a later question cannot displace an attribution with an attached conjunction', async t => {
  const excerpt = 'رويترز أعلنت أمس عن 30 حالة...'
  const parts = ['و' + excerpt, 'لكن هل', excerpt]
  const times = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async () => ({ claims: [{ excerpt, claim: excerpt, occurrence: 1, paused: false }], unfinished: '' }),
    verify: async () => evidence
  }, event => { if (event.type === 'claim') times.push(event.atMs) })
  t.after(() => session.close())
  const speak = microphone(t, session)
  for (let clip = 0; clip < 3; clip++) speak(5, 7)
  await setImmediate()
  assert.deepEqual(times, [0])
})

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

test('overlapping excerpts retain their timestamp before a separate trailing thought', async t => {
  const sentence = 'Bananas, which are berries, grow on herbs.'
  const parts = [sentence + ' As for', 'other fruits,', 'I wonder which are berries...']
  const cards = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async () => ({
      claims: [sentence, 'which are berries'].map(excerpt => ({ excerpt, claim: excerpt, occurrence: 1, paused: false })),
      unfinished: '', ready: false
    }),
    verify: async () => evidence
  }, event => { if (event.type === 'claim') cards.push(event) })
  t.after(() => session.close())
  const speak = microphone(t, session)
  for (let clip = 0; clip < 3; clip++) speak(5, 7)
  await setImmediate()
  assert.deepEqual(cards.map(card => card.atMs), [0, 0])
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
    const { current, heldExcerpts } = JSON.parse(request.input)
    const claims = (heldExcerpts ? facts : [facts[0] + '.']).filter(fact => current.includes(fact))
      .map(excerpt => ({ excerpt, claim: excerpt, paused: false, occurrence: 1 }))
    if (claims.length > 1) {
      assert.deepEqual(heldExcerpts, [facts[0]])
      assert.match(request.instructions, /up to 4 publicly checkable/)
    }
    const text = JSON.stringify({ claims, ready: true, unfinished: '' })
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

test('a trailing duplicate inside a broad quote affects the pause without creating extra slots', async t => {
  const opening = 'Sales rose. Again, sales rose, um...'
  const parts = ['Thank you.', opening, 'by 5%.']
  const checks = []
  let held
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async (current, _previous, _signal, carried) => {
      if (carried) {
        held = carried
        return selected(current)
      }
      const short = { excerpt: 'Sales rose', claim: 'Sales rose.' }
      const broad = { excerpt: opening, claim: 'The speaker repeated the figure.' }
      const repeats = [{ ...short, excerpt: 'sales rose, um...', paused: true }]
      return { claims: [short, broad], repeats, unfinished: '', ready: false }
    },
    verify: async claim => { checks.push(claim); return evidence }
  }, () => {})
  t.after(() => session.close())
  const speak = microphone(t, session)
  speak(160, 0)
  await setImmediate()
  assert.deepEqual(checks, [])
  speak(5, 0)
  session.stop()
  await setImmediate()
  assert.equal(held.slots.length, 2)
  assert.equal(checks.length, 1)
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
    const text = JSON.stringify({ ready: false, claims, unfinished: '' })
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

test('four shared claims can cross another forced cut and leave three slots for new speech', async t => {
  const report = 'The bureau reported yesterday'
  const one = report + ' that sales rose...'
  const four = one + ' profits fell, prices rose and wages fell...'
  const facts = ['A rose.', 'B fell.', 'C grew.']
  const parts = [report, 'that sales rose...', 'profits fell,', 'prices rose and wages fell...', facts.join(' ')]
  const checks = []
  const sizes = []
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { current, heldExcerpts = [] } = JSON.parse(JSON.parse(body).input)
    sizes.push(heldExcerpts.length)
    assert.ok(heldExcerpts.every(excerpt => current.includes(excerpt)))
    const claims = [{ excerpt: one, claim: 'Sales rose.' }]
    if (current.includes(four)) {
      for (const claim of ['Profits fell.', 'Prices rose.', 'Wages fell.']) claims.push({ excerpt: four, claim })
    }
    if (current.endsWith(facts.join(' '))) {
      for (const claim of facts) claims.push({ excerpt: claim, claim })
    }
    const text = JSON.stringify({ claims, ready: false, unfinished: '' })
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
    assert.deepEqual(checks, [])
  }
  speak(5, 0)
  session.stop()
  await setImmediate()
  assert.deepEqual(sizes, [0, 1, 4])
  assert.deepEqual(checks, ['Sales rose.', 'Profits fell.', 'Prices rose.', 'Wages fell.', ...facts])
})

test('an unfinished qualifier retains its held slot but never releases the weaker assertion', async t => {
  const first = 'Acme sales rose...'
  const fresh = ['A rose.', 'B grew.', 'C fell.']
  const parts = ['Acme sales', 'rose...', 'by', '5%. ' + fresh.join(' ')]
  const checks = []
  const slots = []
  const session = liveSession({
    transcribe: async () => parts.shift(),
    select: async (current, _previous, _signal, held) => {
      slots.push(held?.slots.map(({ start, end }) => current.slice(start, end)))
      if (current === first) return selected(first)
      if (current.endsWith('by')) return { claims: [], unfinished: current }
      const claims = [first + ' by 5%.', ...fresh].slice(0, 3 + (held?.slots.length ?? 0))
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
  assert.deepEqual(slots, [undefined, [first], [first]])
  assert.deepEqual(checks, [first + ' by 5%.', ...fresh])
})

test('the socket can deliver the final queued search when capture ends at the hour limit', () => {
  assert.ok(socketLifetime > 3600000 + 12000 + 3 * 8000 + 35000 + 35000)
})

for (const ending of ['Stop', 'close', 'closing', 'limit']) {
  test('six reselected claims respect five concurrent searches and ' + ending, async t => {
    const opening = 'France, Spain and Germany belong to the EU...'
    const parts = ['Thank you.', opening, 'A rose. B fell. C grew.']
    const held = ['France', 'Spain', 'Germany'].map(name => ({ excerpt: opening, claim: name + ' belongs to the EU.' }))
    const fresh = ['A rose.', 'B fell.', 'C grew.'].map(excerpt => ({ excerpt, claim: excerpt }))
    const gate = Promise.withResolvers()
    const calls = []
    const events = []
    let charges = 0
    let deadlines = 0
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    t.mock.method(AbortSignal, 'timeout', ms => {
      if (ms === 35000) deadlines++
      return timeout(ms)
    })
    let open = true
    const session = liveSession({
      transcribe: async () => parts.shift(),
      select: async text => ({ claims: text.includes('A rose') ? [...held, ...fresh] : held, unfinished: '' }),
      verify: async (_claim, _signal, heardOn) => { calls.push(heardOn); return gate.promise }
    }, event => events.push(event), kind => {
      if (kind !== 'research') return true
      return ++charges < 6 || ending !== 'limit'
    }, () => open)
    t.after(() => session.close())
    assert.equal(session.startedAt, undefined)
    const firstFrame = Date.parse('2026-02-28T23:59:50Z')
    t.mock.method(Date, 'now', () => firstFrame)
    const speak = microphone(t, session)
    speak(160, 0)
    assert.equal(session.startedAt, firstFrame)
    await setImmediate()
    speak(5, 0)
    session.stop()
    await setImmediate()
    assert.equal(calls.length, 5)
    assert.deepEqual(calls, ['2026-02-28', '2026-02-28', '2026-02-28', '2026-03-01', '2026-03-01'])
    assert.equal(charges, 5)
    assert.equal(deadlines, 5)
    assert.equal(events.filter(event => event.type === 'claim').length, 6)
    assert.ok(!events.some(event => event.type === 'done'))
    if (ending === 'close') session.close()
    if (ending === 'closing') open = false
    gate.resolve(evidence)
    await setImmediate()
    assert.equal(calls.length, ending === 'Stop' ? 6 : 5)
    assert.equal(calls.at(-1), '2026-03-01')
    assert.equal(deadlines, calls.length)
    assert.equal(charges, open && ending !== 'close' ? 6 : 5)
    if (open && ending !== 'close') {
      const results = events.filter(event => event.type === 'result')
      assert.equal(results.length, 6)
      assert.equal(results.find(result => result.id === '6').status, ending === 'Stop' ? 'unclear' : 'unavailable')
      assert.equal(events.at(-1).type, 'done')
    }
  })
}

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

for (const separator of [' ', '...', '…', '。']) {
  test('a shared separator cannot join claims across a gap ' + JSON.stringify(separator), async t => {
    const first = 'Bananas are berries' + separator
    const parts = ['Thank you.', first + 'Sales grew 5%...']
    const cards = []
    const session = liveSession({
      transcribe: async () => parts.shift(),
      select: async () => ({
        claims: [first, separator + 'Sales grew 5%...'].map(excerpt => ({ excerpt, claim: excerpt })), unfinished: ''
      }),
      verify: async () => evidence
    }, event => { if (event.type === 'claim') cards.push(event.excerpt) })
    t.after(() => session.close())
    const speak = microphone(t, session)
    speak(160, 0)
    await setImmediate()
    speak(2, 7)
    session.stop()
    await setImmediate()
    assert.deepEqual(cards, [first])
  })
}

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
