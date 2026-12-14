import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openAIProvider } from '../server/provider.js'

test('Astra trial uses the flagship for selection, verification and recap while retaining file transcription', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    if (body instanceof FormData) {
      assert.equal(body.get('model'), 'gpt-transcribe')
      return Response.json({ text: 'Example.' })
    }
    const request = JSON.parse(body)
    requests.push(request)
    const text = request.text ? JSON.stringify({ claims: [], ready: false, unfinished: '', background: [] })
      : request.tools ? 'unclear\nThere is no record.' : 'The date remains uncertain.'
    return Response.json({ status: 'completed', output: [
      ...(request.tools ? [{ type: 'web_search_call', status: 'completed' }] : []),
      { type: 'message', content: [{ type: 'output_text', text }] }
    ] })
  })
  const provider = openAIProvider('test', 'astra')
  const phrase = await provider.transcribe(Buffer.from('test'))
  await provider.select(phrase, '')
  await provider.verify(phrase)
  await provider.summarize([])
  assert.equal(requests.length, 3)
  for (const request of requests) {
    assert.equal(request.model, 'gpt-6.3-astra')
    assert.equal(request.store, false)
    assert.equal(request.temperature, undefined)
    assert.ok(request.reasoning.effort)
  }
  assert.equal(requests[0].text.format.strict, true)
  assert.deepEqual(requests[1].tool_choice, { type: 'web_search' })
  assert.match(requests[1].instructions, /in English/i)
  assert.equal(requests[2].tools, undefined)
  assert.throws(() => openAIProvider('test', 'unknown'), /model profile/i)
})

test('session recaps use a single text request without search and reject copied explanations', async t => {
  const checks = [{ status: 'unclear', excerpt: 'The city grew faster.', explanation: 'No comparison year was given.' }]
  const answers = [checks[0].explanation, 'City growth remains uncertain without a baseline.']
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses')
    const body = JSON.parse(options.body)
    assert.equal(body.store, false)
    assert.equal(body.tools, undefined)
    assert.deepEqual(JSON.parse(body.input), checks)
    return Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: answers.shift() }] }]
    })
  })
  const provider = openAIProvider('test')
  await assert.rejects(provider.summarize(checks), /Invalid session summary/)
  assert.equal(await provider.summarize(checks), 'City growth remains uncertain without a baseline.')
})

test('keeps the provider key server-side and sends exact claim excerpts through the pipeline', async t => {
  const excerpt = 'The House has 435 seats.'
  const claim = 'The U.S. House has 435 full-voting seats.'
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, ...options })
    if (url.endsWith('/audio/transcriptions')) {
      return Response.json({ text: excerpt })
    }
    const body = JSON.parse(options.body)
    if (body.tools) {
      const text = 'supported\nFederal law sets 435 full-voting seats.'
      return Response.json({
        status: 'completed',
        output: [
          { type: 'web_search_call', status: 'completed' },
          { type: 'message', content: [{ type: 'output_text', text, annotations: [{
            type: 'url_citation', start_index: text.length, end_index: text.length,
            title: 'U.S. House', url: 'https://www.house.gov/the-house-explained'
          }] }] }
        ]
      })
    }
    return Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{
        type: 'output_text',
        text: JSON.stringify({ ready: true, unfinished: '', claims: [
          { excerpt, claim, followUpTo: '', basis: 'public_record', retry: false }, { excerpt: 'Invented excerpt', claim, followUpTo: '', basis: 'public_record', retry: false }
        ] })
      }] }]
    })
  })

  const provider = openAIProvider('synthetic-provider-credential')
  const signal = new AbortController().signal
  const text = await provider.transcribe(Buffer.from('synthetic wav'), signal)
  const context = 'Opening remarks.\nWe are discussing Congress.\nThe next topic is representation.'
  const { claims, ready } = await provider.select(text, context, signal)
  assert.equal(ready, false, 'a fabricated excerpt prevents early release')
  assert.deepEqual(claims, [{ excerpt, claim, followUpTo: '' }])
  const result = await provider.verify(claim, signal, '2026-03-01')

  const [transcription, selection, research] = calls
  assert.equal(transcription.url, 'https://api.openai.com/v1/audio/transcriptions')
  assert.equal(transcription.body.get('file').type, 'audio/wav')
  assert.equal(transcription.body.get('model'), 'gpt-transcribe')
  assert.equal(selection.url, 'https://api.openai.com/v1/responses')
  const selectionBody = JSON.parse(selection.body)
  assert.equal(selectionBody.model, 'gpt-4.1-mini')
  assert.equal(selectionBody.temperature, 0)
  assert.equal(selectionBody.store, false)
  assert.deepEqual(JSON.parse(selectionBody.input), { current: excerpt, previous: context, issued: [] })
  const researchBody = JSON.parse(research.body)
  assert.equal(researchBody.model, 'gpt-5.4-mini')
  assert.equal(researchBody.store, false)
  assert.match(researchBody.instructions, /can sometimes/i)
  assert.match(researchBody.instructions, /in English/i)
  assert.doesNotMatch(researchBody.instructions, /in the excerpt's language/i)
  assert.equal(JSON.parse(researchBody.input).heardOn, '2026-03-01')
  assert.deepEqual(researchBody.tool_choice, { type: 'web_search' })
  assert.equal(JSON.parse(researchBody.input).claim, claim)
  assert.equal(research.body.includes('Opening remarks.'), false)
  for (const call of calls) {
    assert.equal(call.headers.Authorization, 'Bearer synthetic-provider-credential')
    assert.equal(call.signal, signal)
  }
  assert.equal(result.status, 'supported')
  assert.equal(result.sources[0].url, 'https://www.house.gov/the-house-explained')
  assert.equal(JSON.stringify(result).includes('synthetic-provider-credential'), false)
})

function verificationReplay(t, parts, translation) {
  const requests = []
  const signal = new AbortController().signal
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const request = JSON.parse(options.body)
    requests.push(request)
    assert.equal(options.signal, signal)
    let text = 'unclear\n'
    const annotations = []
    if (request.tools) {
      for (const [i, part] of parts.entries()) {
        text += part
        if (i === parts.length - 1) break
        const offset = Array.from(text).length
        annotations.push({ type: 'url_citation', start_index: offset, end_index: offset,
          title: '市档案馆', url: 'https://city.example/' + i })
      }
    } else {
      text = JSON.stringify({ parts: translation })
    }
    return Response.json({ status: 'completed', output: [
      ...(request.tools ? [{ type: 'web_search_call', status: 'completed' }] : []),
      { type: 'message', content: [{ type: 'output_text', text, annotations }] }
    ] })
  })
  const excerpt = 'El puente se inauguró en 1991.'
  const result = openAIProvider('test').verify(excerpt, signal, '2026-03-01', { excerpt })
  return { requests, result, excerpt }
}

test('English explanations keep the original speech and citation titles without another request', async t => {
  const text = 'The public archive does not give a date.'
  const { requests, result, excerpt } = verificationReplay(t, [text, ''])
  const check = await result
  assert.equal(requests.length, 1)
  assert.equal(JSON.parse(requests[0].input).excerpt, excerpt)
  assert.equal(check.explanation, text)
  assert.equal(check.sources[0].title, '市档案馆')
})

test('a foreign explanation gets one English translation with the original verdict and citation positions', async t => {
  const parts = ['市档案馆没有说明日期。', '另一份报告只提到年份。', '']
  const first = '📅 The archive gives no date.'
  const second = ' Another report lists only a year.'
  const { requests, result } = verificationReplay(t, parts, [first, second, ''])
  const check = await result
  assert.equal(requests.length, 2)
  assert.equal(requests[1].tools, undefined)
  assert.equal(requests[1].store, false)
  assert.deepEqual(JSON.parse(requests[1].input), parts)
  assert.deepEqual(check, {
    status: 'unclear', explanation: first + second,
    sources: [
      { title: '市档案馆', url: 'https://city.example/0', offset: first.length },
      { title: '市档案馆', url: 'https://city.example/1', offset: first.length + second.length }
    ]
  })
})

test('a second sentence in another language triggers repair even without citations', async t => {
  const original = 'The public archive includes records from every year since 1980. 开幕日期不明。'
  const english = 'The public archive includes records from every year since 1980. The opening date is unknown.'
  const { requests, result } = verificationReplay(t, [original], [english])
  assert.deepEqual(await result, { status: 'unclear', explanation: english, sources: [] })
  assert.equal(requests.length, 2)
})

test('a short Spanish answer with an ambiguous language score needs English prose', async t => {
  const { requests, result } = verificationReplay(t, ['No está claro.'], ['The claim remains unclear.'])
  assert.equal((await result).explanation, 'The claim remains unclear.')
  assert.equal(requests.length, 2)
})

for (const [failure, translation] of [
  ['non-English translation', ['No se publicó la fecha de apertura.', '']],
  ['lost citation boundary', ['The opening date is unknown.']],
  ['invented text after a citation', ['The opening date is unknown.', 'New evidence emerged.']]
]) {
  test('verification rejects ' + failure + ' without repeating research', async t => {
    const { requests, result } = verificationReplay(t, ['Il rapporto non indica la data di apertura.', ''], translation)
    await assert.rejects(result, /translation/i)
    assert.equal(requests.length, 2)
  })
}

test('the model can hold only an exact unfinished suffix and cannot research part of it early', async t => {
  const current = 'The school is open. Costs fell by'
  const complete = { excerpt: 'The school is open.', claim: 'The school is open.', followUpTo: '' }
  const premature = { excerpt: 'Costs fell', claim: 'Costs fell.', followUpTo: '' }
  const answers = [
    { ready: true, claims: [complete, premature], unfinished: 'Costs fell by' },
    { ready: false, claims: [], unfinished: 'Unspoken words' },
    { ready: 'true', claims: [complete], unfinished: '' },
    { ready: true, claims: [complete], unfinished: '' }
  ]
  t.mock.method(globalThis, 'fetch', async () => {
    const answer = answers.shift()
    answer.claims = answer.claims.map(item => ({ ...item, basis: 'public_record', retry: false }))
    return Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }]
    })
  })
  const provider = openAIProvider('test')
  assert.deepEqual(await provider.select(current, ''), { ready: false, claims: [complete], unfinished: 'Costs fell by' })
  await assert.rejects(provider.select(current, ''), /Invalid claim selection/)
  await assert.rejects(provider.select(current, ''), /Invalid claim selection/)
  const ready = await provider.select(complete.excerpt, '')
  assert.equal(ready.ready, true)
})

test('a follow-up needs a real earlier card and an exact new excerpt', async t => {
  const previous = 'The council raised bus fares.'
  const current = 'By 12% in 2024.'
  const issued = [{ id: '3', claim: previous }]
  const update = { excerpt: current, claim: 'The council raised bus fares by 12% in 2024.', followUpTo: '3' }
  const answers = [
    [update], [{ ...update, followUpTo: '8' }], [{ ...update, excerpt: previous + ' ' + current }],
    [{ ...update, followUpTo: 3 }], [{ ...update, excerpt: ' ' }]
  ]
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body)
    assert.deepEqual(JSON.parse(request.input), { current, previous, issued })
    assert.deepEqual(request.text.format.schema.properties.claims.items.properties.retry.enum, [false])
    assert.equal(request.store, false)
    const text = JSON.stringify({ ready: true, unfinished: '', claims: answers.shift().map(item => ({ basis: 'public_record', retry: false, ...item })) })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const provider = openAIProvider('test')
  const select = () => provider.select(current, previous, undefined, issued)
  assert.deepEqual(await select(), { ready: true, unfinished: '', claims: [update] })
  while (answers.length) assert.deepEqual(await select(), { ready: false, unfinished: '', claims: [] })
})

test('only a failed card ID can be retried, and its original research assertion survives paraphrasing', async t => {
  const excerpt = 'By 12% in 2024.'
  const original = 'Fares rose by 12% in 2024.'
  const issued = [{ id: '1', claim: 'Fares rose.' }, { id: '2', claim: original, excerpt, retryable: true }]
  const retry = { excerpt, claim: 'In 2024, fares rose 12%.', followUpTo: '2', basis: 'public_record', retry: true }
  const answers = [retry, { ...retry, followUpTo: '1' }, { ...retry, followUpTo: '9' }, { ...retry, followUpTo: '' }]
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body)
    assert.deepEqual(request.text.format.schema.properties.claims.items.properties.retry.enum, [false, true])
    const text = JSON.stringify({ ready: true, unfinished: '', claims: [answers.shift()] })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const provider = openAIProvider('test')
  const select = () => provider.select(excerpt, original, undefined, issued)
  assert.deepEqual((await select()).claims, [{ excerpt, claim: original, followUpTo: '' }])
  while (answers.length) assert.deepEqual(await select(), { ready: false, unfinished: '', claims: [] })
  const correction = 'No, by 15% in 2024.'
  answers.push({ ...retry, excerpt: correction, claim: 'Fares rose by 15% in 2024.' })
  assert.deepEqual(await provider.select(correction, original, undefined, issued),
    { ready: false, unfinished: '', claims: [] })
  answers.push({ ...retry, excerpt: correction, claim: original, retry: false })
  assert.deepEqual(await provider.select(correction, original, undefined, issued),
    { ready: false, unfinished: '', claims: [] })
})

const independent = item => ({ followUpTo: '', ...item })
const selectionText = result => JSON.stringify({
  ...result, claims: result.claims.map(item => ({ basis: 'public_record', retry: false, ...independent(item) }))
})

test('a repeated scientific assertion keeps its future date through selection and research', async t => {
  const phrase = 'The Moon will complete ten orbits tomorrow.'
  const heardOn = '2026-12-31'
  const dateClaim = { excerpt: phrase, claim: phrase, basis: 'general_knowledge' }
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body)
    requests.push(request)
    const text = request.tools ? 'unclear\nThere is no matching evidence.'
      : selectionText({ ready: true, unfinished: '', claims: [
        { ...dateClaim, occurrence: 1 }, { ...dateClaim, occurrence: 2 }
      ] })
    return Response.json({ status: 'completed', output: [
      ...(request.tools ? [{ type: 'web_search_call', status: 'completed' }] : []),
      { type: 'message', content: [{ type: 'output_text', text }] }
    ] })
  })
  const provider = openAIProvider('test')
  const result = await provider.select(phrase + ' ' + phrase, phrase)
  assert.equal(result.ready, true)
  assert.equal(result.claims.length, 1)
  const { claim, excerpt } = result.claims[0]
  await provider.verify(claim, undefined, heardOn, { excerpt })
  assert.match(requests[0].instructions, /future tense is allowed/i)
  assert.doesNotMatch(requests[0].instructions, /omit predictions|exclude .*predictions of a specific/i)
  assert.match(requests[1].instructions, /relative dates.*heardOn/i)
  assert.deepEqual(JSON.parse(requests[1].input), { heardOn, excerpt: phrase, claim: phrase })
})

test('only independently checkable claims pass to research, in the original script', async t => {
  const personal = 'Шта сам добио? Шал.'
  const fact = 'Снег може бити ружичаст.'
  const text = selectionText({ ready: true, unfinished: '', claims: [
    { basis: 'none', excerpt: personal, claim: 'Добио сам шал.' },
    // The model sometimes counts sentences instead of matches of this exact quote.
    { basis: 'general_knowledge', excerpt: fact, claim: fact, occurrence: 2 }
  ] })
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body)
    assert.ok(request.text.format.schema.properties.claims.items.required.includes('basis'))
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const result = await openAIProvider('test').select(personal + ' ' + fact, '')
  assert.deepEqual(result.claims, [independent({ excerpt: fact, claim: fact, occurrence: 1 })])
})

test('an observation followed by emphasis keeps the exact words without an invented full stop', async t => {
  const words = 'The lake near Bergen can look green'
  const text = selectionText({ ready: true, unfinished: '', claims: [
    { excerpt: words + '.', claim: words + '.', occurrence: 1 }
  ] })
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
  }))
  const provider = openAIProvider('test')
  const result = await provider.select(words + ', that’s a fact.', '')
  assert.deepEqual(result.claims, [independent({ excerpt: words, claim: words + '.', occurrence: 1 })])
  for (const speech of [words + '?', words + 'ish.', words + ', or ' + words + '?', 'The lake near Oslo can look green.']) {
    await assert.rejects(provider.select(speech, ''), /Invalid claim selection/)
  }
})

test('a trailing pause leaves the words intact and preserves an exact unfinished suffix', async t => {
  const provider = openAIProvider('test')
  const complete = 'I heard lakes can sometimes look pink in Australia'
  const fact = { excerpt: complete, claim: 'Lakes can sometimes look pink in Australia.' }
  const fragment = 'I heard it can sometimes …'
  const pauses = [
    'The tax rate rose by 5%...', 'The law passed in 2024 …', 'Production fell. . .', 'Production fell….',
    '売上が5%増えた……。', 'Production fell…”)',
    'One equals 0.999...', 'A third is 0,333…', 'One equals 0.999\u202f999…',
    '2 = 1 + 1/2 + 1/4 + …', 'In hexadecimal, 1 = 0.FFFF…',
    'One equals zero point nine nine nine...'
  ]
  const cases = [
    { current: complete, claims: [fact], unfinished: '', ready: true },
    { current: complete + '...', claims: [fact], unfinished: '' },
    { current: complete + '…', claims: [fact], unfinished: '' },
    { current: complete + '. ' + fragment, claims: [fact], unfinished: fragment },
    { current: fragment, claims: [], unfinished: fragment },
    { current: 'Can lakes look pink?', claims: [], unfinished: '' },
    ...pauses.map(current => ({ current, claims: [{ excerpt: current, claim: current }], unfinished: '' }))
  ]
  const responses = cases.values()
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { current, claims, unfinished } = responses.next().value
    const request = JSON.parse(body)
    assert.equal(JSON.parse(request.input).current, current)
    assert.equal(request.temperature, 0)
    assert.match(request.instructions, /everyday and\s+scientific/i)
    assert.match(request.instructions, /I heard/)
    assert.doesNotMatch(request.instructions, /consequential|prefer numbers/i)
    const text = selectionText({ ready: !unfinished && claims.length > 0, claims, unfinished })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  for (const { current, claims, unfinished, ready = false } of cases) {
    const result = await provider.select(current, '')
    assert.deepEqual(result.claims, claims.map(independent))
    assert.equal(result.unfinished, unfinished)
    assert.equal(result.ready, ready)
  }
  assert.deepEqual(await provider.select('…', ''), { ready: false, claims: [], unfinished: '' })
})

test('the selector can identify omitted hesitation in any script', async t => {
  const current = '产量增长了80%，嗯…'
  const claim = { excerpt: '产量增长了80%', claim: '产量增长了80%。', occurrence: 1, paused: true }
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body)
    const item = request.text.format.schema.properties.claims.items
    assert.ok(item.required.includes('paused') && item.required.includes('occurrence'))
    assert.equal(JSON.parse(request.input).current, current)
    const invalid = { excerpt: 'Not spoken', claim: 'Not spoken' }
    const text = selectionText({ ready: true, claims: [invalid, claim], unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const result = await openAIProvider('test').select(current, '')
  assert.deepEqual(result, { claims: [independent(claim)], ready: false, unfinished: '' })
})

test('hesitation keeps the pause open only until substantive speech resumes', async t => {
  const prefix = 'Sales grew 5%'
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body)
    assert.ok(request.text.format.schema.properties.claims.items.required.includes('paused'))
    const { current } = JSON.parse(request.input)
    const excerpt = current.endsWith('um.') && current.includes(prefix) ? prefix : current
    const claims = [{ excerpt, claim: excerpt, occurrence: 1, paused: !current.endsWith('in Berlin.') }]
    const text = selectionText({ claims, ready: true, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const provider = openAIProvider('test')
  for (const text of ['Well... Sales grew 5%, um.', 'Sales grew 5%, um.', 'I heard lakes can look pink, um.',
    'Sales grew 5%... um.', 'Sales grew 5%… uh.', 'Sales grew 5%... 嗯。', 'Sales grew 5%... euh.',
    'Sales grew 5%—', 'Sales... grew 5%—', 'Sales... grew 5%,']) {
    const paused = await provider.select(text, '')
    assert.equal(paused.ready, false)
  }
  for (const ending of ['... in 2021.', '... in Berlin.']) {
    const qualified = await provider.select(prefix + ending, '')
    assert.equal(qualified.ready, true)
  }
})

test('a rejected final excerpt leaves the surviving claim’s pause intact', async t => {
  const valid = { excerpt: 'Sales grew 5%', claim: 'Sales grew 5%.', paused: true }
  const invalid = { excerpt: 'Unspoken', claim: 'Unspoken.', paused: false }
  t.mock.method(globalThis, 'fetch', async () => {
    const text = selectionText({ ready: false, claims: [valid, invalid], unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const selection = await openAIProvider('test').select('Sales grew 5%...', '')
  assert.deepEqual(selection, { ready: false, claims: [independent(valid)], unfinished: '' })
})

test('a repeated attribution after an apostrophe keeps its final position and pause', async t => {
  const phrase = 'OMS a annoncé hier 30 cas'
  const fact = { excerpt: 'Paris est en France.', claim: 'Paris est en France.' }
  const report = { excerpt: phrase, claim: phrase, occurrence: 2, paused: true }
  t.mock.method(globalThis, 'fetch', async () => {
    const text = selectionText({ ready: false, claims: [fact, report], unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  for (const prefix of ['Est-ce que l’', 'Est-ce que ']) {
    const current = prefix + phrase + ' ? Paris est en France. Oui, l’' + phrase + ', euh…'
    const result = await openAIProvider('test').select(current, '')
    assert.deepEqual(result.claims, [fact, report].map(independent))
  }
})

test('only the first three spoken claims survive an oversized reversed response', async t => {
  const claims = ['A rose.', 'B fell.', 'C rose.', 'D fell.'].map(excerpt => ({ excerpt, claim: excerpt, occurrence: 1 }))
  t.mock.method(globalThis, 'fetch', async () => {
    const text = selectionText({ ready: true, claims: claims.toReversed(), unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const result = await openAIProvider('test').select(claims.map(item => item.excerpt).join(' '), '')
  assert.deepEqual(result.claims, claims.slice(0, 3).map(independent))
  assert.equal(result.ready, false)
})

test('a repeated phrase in an unfinished claim cannot be borrowed from an earlier question', async t => {
  const unfinished = 'sales rose by'
  const claims = [{ excerpt: 'sales rose', occurrence: 2, claim: 'Sales rose.' }]
  t.mock.method(globalThis, 'fetch', async () => {
    const text = selectionText({ ready: false, claims, unfinished })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const result = await openAIProvider('test').select('Did you say sales rose? Yes, ' + unfinished, '')
  assert.deepEqual(result, { ready: false, claims: [], unfinished })
})

test('unselected context cannot take a slot from an actual held quote', async t => {
  const context = 'Bananas are berries. '
  const earlier = 'Bats are mammals...'
  const fresh = 'Petals can be red.'
  const prefix = context + earlier
  const claims = [context.trim(), earlier, fresh].map(excerpt => ({ excerpt, claim: excerpt }))
  t.mock.method(globalThis, 'fetch', async () => {
    const text = selectionText({ ready: true, claims, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const held = { length: prefix.length, start: context.length, end: prefix.length }
  const result = await openAIProvider('test').select(prefix + ' ' + fresh, '', undefined, [], held)
  assert.deepEqual(result.claims, claims.slice(1).map(independent))
})

test('a duplicate with a leading separator cannot use the third slot in ordinary speech', async t => {
  const claims = [
    { excerpt: 'Sales rose.', claim: 'Sales rose.' },
    { excerpt: 'Imports rose.', claim: 'Imports rose.' },
    { excerpt: 'Exports rose.', claim: 'Exports rose.' },
    { excerpt: '... Imports rose.', claim: 'Imports rose.' }
  ]
  t.mock.method(globalThis, 'fetch', async () => {
    const text = selectionText({ ready: true, claims, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const result = await openAIProvider('test').select('Sales rose... Imports rose. Exports rose.', '')
  assert.deepEqual(result.claims.map(item => item.claim), ['Sales rose.', 'Imports rose.', 'Exports rose.'])
})
