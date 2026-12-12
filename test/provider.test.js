import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openAIProvider } from '../server/provider.js'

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
          { excerpt, claim, followUpTo: '', retry: false }, { excerpt: 'Invented excerpt', claim, followUpTo: '', retry: false }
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
  const result = await provider.verify(claim, signal)

  const [transcription, selection, research] = calls
  assert.equal(transcription.url, 'https://api.openai.com/v1/audio/transcriptions')
  assert.equal(transcription.body.get('file').type, 'audio/wav')
  assert.equal(transcription.body.get('model'), 'gpt-transcribe')
  assert.equal(selection.url, 'https://api.openai.com/v1/responses')
  const selectionBody = JSON.parse(selection.body)
  assert.equal(selectionBody.store, false)
  assert.deepEqual(JSON.parse(selectionBody.input), { current: excerpt, previous: context, issued: [] })
  const researchBody = JSON.parse(research.body)
  assert.equal(researchBody.store, false)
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
    answer.claims = answer.claims.map(item => ({ ...item, retry: false }))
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
    const text = JSON.stringify({ ready: true, unfinished: '', claims: answers.shift().map(item => ({ retry: false, ...item })) })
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
  const retry = { excerpt, claim: 'In 2024, fares rose 12%.', followUpTo: '2', retry: true }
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
