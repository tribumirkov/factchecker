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
        text: JSON.stringify({ ready: true, unfinished: '', claims: [{ excerpt, claim }, { excerpt: 'Invented excerpt', claim }] })
      }] }]
    })
  })

  const provider = openAIProvider('synthetic-provider-credential')
  const signal = new AbortController().signal
  const text = await provider.transcribe(Buffer.from('synthetic wav'), signal)
  const context = 'Opening remarks.\nWe are discussing Congress.\nThe next topic is representation.'
  const { claims, ready } = await provider.select(text, context, signal)
  assert.equal(ready, false, 'a fabricated excerpt prevents early release')
  assert.deepEqual(claims, [{ excerpt, claim }])
  const result = await provider.verify(claim, signal, '2026-03-01')

  const [transcription, selection, research] = calls
  assert.equal(transcription.url, 'https://api.openai.com/v1/audio/transcriptions')
  assert.equal(transcription.body.get('file').type, 'audio/wav')
  assert.equal(transcription.body.get('model'), 'gpt-transcribe')
  assert.equal(selection.url, 'https://api.openai.com/v1/responses')
  const selectionBody = JSON.parse(selection.body)
  assert.equal(selectionBody.store, false)
  assert.deepEqual(JSON.parse(selectionBody.input), { current: excerpt, previous: context })
  const researchBody = JSON.parse(research.body)
  assert.equal(researchBody.store, false)
  assert.match(researchBody.instructions, /can sometimes/i)
  assert.deepEqual(researchBody.tool_choice, { type: 'web_search' })
  assert.equal(JSON.parse(researchBody.input).claim, claim)
  assert.equal(JSON.parse(researchBody.input).heardOn, '2026-03-01')
  assert.equal(research.body.includes('Opening remarks.'), false)
  for (const call of calls) {
    assert.equal(call.headers.Authorization, 'Bearer synthetic-provider-credential')
    assert.equal(call.signal, signal)
  }
  assert.equal(result.status, 'supported')
  assert.equal(result.sources[0].url, 'https://www.house.gov/the-house-explained')
  assert.equal(JSON.stringify(result).includes('synthetic-provider-credential'), false)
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
    const text = JSON.stringify({ ready: !unfinished && claims.length > 0, claims, unfinished })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  for (const { current, claims, unfinished, ready = false } of cases) {
    const result = await provider.select(current, '')
    assert.deepEqual(result.claims, claims)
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
    const text = JSON.stringify({ ready: true, claims: [invalid, claim], unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const result = await openAIProvider('test').select(current, '')
  assert.deepEqual(result, { claims: [claim], ready: false, unfinished: '' })
})

test('hesitation keeps the pause open only until substantive speech resumes', async t => {
  const prefix = 'Sales grew 5%'
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body)
    assert.ok(request.text.format.schema.properties.claims.items.required.includes('paused'))
    const { current } = JSON.parse(request.input)
    const excerpt = current.endsWith('um.') && current.includes(prefix) ? prefix : current
    const claims = [{ excerpt, claim: excerpt, occurrence: 1, paused: !current.endsWith('in Berlin.') }]
    const text = JSON.stringify({ claims, ready: true, unfinished: '' })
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
    const text = JSON.stringify({ ready: false, claims: [valid, invalid], unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const selection = await openAIProvider('test').select('Sales grew 5%...', '')
  assert.deepEqual(selection, { ready: false, claims: [valid], unfinished: '' })
})

test('a repeated attribution after an apostrophe keeps its final position and pause', async t => {
  const phrase = 'OMS a annoncé hier 30 cas'
  const fact = { excerpt: 'Paris est en France.', claim: 'Paris est en France.' }
  const report = { excerpt: phrase, claim: phrase, occurrence: 2, paused: true }
  t.mock.method(globalThis, 'fetch', async () => {
    const text = JSON.stringify({ ready: false, claims: [fact, report], unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  for (const prefix of ['Est-ce que l’', 'Est-ce que ']) {
    const current = prefix + phrase + ' ? Paris est en France. Oui, l’' + phrase + ', euh…'
    const result = await openAIProvider('test').select(current, '')
    assert.deepEqual(result.claims, [fact, report])
  }
})

test('only the first three spoken claims survive an oversized reversed response', async t => {
  const claims = ['A rose.', 'B fell.', 'C rose.', 'D fell.'].map(excerpt => ({ excerpt, claim: excerpt, occurrence: 1 }))
  t.mock.method(globalThis, 'fetch', async () => {
    const text = JSON.stringify({ ready: true, claims: claims.toReversed(), unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const result = await openAIProvider('test').select(claims.map(item => item.excerpt).join(' '), '')
  assert.deepEqual(result.claims, claims.slice(0, 3))
  assert.equal(result.ready, false)
})

test('a repeated phrase in an unfinished claim cannot be borrowed from an earlier question', async t => {
  const unfinished = 'sales rose by'
  const claims = [{ excerpt: 'sales rose', occurrence: 2, claim: 'Sales rose.' }]
  t.mock.method(globalThis, 'fetch', async () => {
    const text = JSON.stringify({ ready: false, claims, unfinished })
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
    const text = JSON.stringify({ ready: true, claims, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const held = { length: prefix.length, slots: [{ start: context.length, end: prefix.length }] }
  const result = await openAIProvider('test').select(prefix + ' ' + fresh, '', undefined, held)
  assert.deepEqual(result.claims, claims.slice(1))
})

test('broad and nested held excerpts each keep a matching assertion', async t => {
  const first = 'In France, Paris is the capital'
  const second = 'Lyon is the third largest city'
  const prefix = first + ' and ' + second + '...'
  const broad = { start: 0, end: prefix.length }
  const nested = { start: first.indexOf('Paris'), end: first.length }
  const claims = [first, second, 'A rose.', 'B fell.', 'C grew.'].map(excerpt => ({ excerpt, claim: excerpt }))
  t.mock.method(globalThis, 'fetch', async () => {
    const text = JSON.stringify({ ready: true, claims, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const current = prefix + ' A rose. B fell. C grew.'
  for (const slots of [[broad, nested], [nested, broad]]) {
    const result = await openAIProvider('test').select(current, '', undefined, { length: prefix.length, slots })
    assert.deepEqual(result.claims, claims)
  }
})

test('duplicate broad claims cannot displace an exact nested assertion', async t => {
  const nested = 'whose capital is Rome'
  const prefix = 'Italy, whose capital is Rome, grows olives and grapes...'
  const outer = { start: 0, end: prefix.length }
  const start = prefix.indexOf(nested)
  const inner = { start, end: start + nested.length }
  const claims = [
    { excerpt: prefix, claim: 'Italy grows olives.' },
    { excerpt: prefix, claim: 'Italy grows grapes.' },
    { excerpt: nested, claim: 'Rome is the capital of Italy.' }
  ]
  t.mock.method(globalThis, 'fetch', async () => {
    const text = JSON.stringify({ ready: true, claims, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  for (const slots of [[outer, inner], [inner, outer]]) {
    const held = { length: prefix.length, slots }
    const result = await openAIProvider('test').select(prefix + ' in 2021.', '', undefined, held)
    assert.deepEqual(result.claims, [claims[0], claims[2]])
  }
})

test('duplicate research claims cannot occupy a second reservation or a fresh slot', async t => {
  const prefix = 'France produces wine, and Paris is its capital...'
  const start = prefix.indexOf('Paris')
  const slots = [{ start: 0, end: prefix.length }, { start, end: prefix.length }]
  const claims = [
    { excerpt: prefix, claim: 'France produces wine.' },
    { excerpt: 'France produces wine', claim: 'FRANCE produces wine' },
    { excerpt: 'Paris is its capital', claim: 'Paris is the capital of France.' },
    { excerpt: 'Wine is produced in France.', claim: 'France produces wine!' },
    ...['A rose.', 'B grew.', 'C fell.'].map(excerpt => ({ excerpt, claim: excerpt }))
  ]
  t.mock.method(globalThis, 'fetch', async () => {
    const text = JSON.stringify({ ready: true, claims, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const current = prefix + ' Wine is produced in France. A rose. B grew. C fell.'
  const result = await openAIProvider('test').select(current, '', undefined, { length: prefix.length, slots })
  assert.deepEqual(result.claims, [claims[0], claims[2], ...claims.slice(4)])
})

test('a different excerpt for an assigned claim can free a nested slot', async t => {
  const prefix = 'Costs, profits, sales, revenue...'
  const revenue = prefix.indexOf('revenue')
  const slots = [{ start: 0, end: prefix.length }, { start: 0, end: prefix.indexOf('sales') },
    { start: revenue, end: prefix.length }]
  const claims = [
    { excerpt: 'Costs', claim: 'Costs increased.' },
    { excerpt: 'sales', claim: 'Sales increased.' },
    { excerpt: 'profits', claim: 'Profits increased.' },
    { excerpt: 'revenue', claim: 'Sales increased.' }
  ]
  t.mock.method(globalThis, 'fetch', async () => {
    const text = JSON.stringify({ ready: false, claims, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const result = await openAIProvider('test').select(prefix + ' all increased.', '', undefined, { length: prefix.length, slots })
  assert.deepEqual(result.claims, [claims[0], claims[2], claims[3]])
})

test('a duplicate with a leading separator cannot use the third slot in ordinary speech', async t => {
  const claims = [
    { excerpt: 'Sales rose.', claim: 'Sales rose.' },
    { excerpt: 'Imports rose.', claim: 'Imports rose.' },
    { excerpt: 'Exports rose.', claim: 'Exports rose.' },
    { excerpt: '... Imports rose.', claim: 'Imports rose.' }
  ]
  t.mock.method(globalThis, 'fetch', async () => {
    const text = JSON.stringify({ ready: true, claims, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const result = await openAIProvider('test').select('Sales rose... Imports rose. Exports rose.', '')
  assert.deepEqual(result.claims.map(item => item.claim), ['Sales rose.', 'Imports rose.', 'Exports rose.'])
})

test('eligible speech order and held reservations are independent of duplicate context', async t => {
  const provider = openAIProvider('test')
  let claims
  t.mock.method(globalThis, 'fetch', async () => {
    const text = JSON.stringify({ ready: true, claims, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const held = prefix => ({ length: prefix.length, slots: [{ start: 0, end: prefix.length }] })
  const sale = { excerpt: 'Sales rose...', claim: 'Sales rose.', occurrence: 1 }
  const later = { ...sale, occurrence: 2, paused: true }
  const profit = { excerpt: 'Sales rose... and profits fell.', claim: 'Profits fell.' }
  claims = [sale, profit, later]
  const repeated = await provider.select(profit.excerpt + ' Again, Sales rose...', '', undefined, held(sale.excerpt))
  assert.deepEqual(repeated.claims, [sale, profit])
  assert.deepEqual(repeated.repeats, [later])

  const first = { excerpt: 'Sales rose', claim: sale.claim, paused: false }
  const filler = { excerpt: 'Sales rose, um.', claim: sale.claim, paused: true }
  claims = [first, filler]
  const hesitating = await provider.select(filler.excerpt, '')
  assert.equal(hesitating.ready, false)
  assert.deepEqual(hesitating.repeats, [filler])
  claims = [first, { ...first, occurrence: 2 }]
  const ready = await provider.select('Sales rose. Sales rose.', '')
  assert.equal(ready.ready, true)
  assert.equal(ready.claims.length, 1)

  const old = 'Earlier. Sales rose...'
  const fresh = ['A rose.', 'B grew.', 'C fell.'].map(excerpt => ({ excerpt, claim: excerpt }))
  const context = { excerpt: 'Earlier.', claim: 'An earlier fact.' }
  claims = [context, sale, ...fresh, { ...context, occurrence: 2 }]
  const slots = [{ start: old.indexOf('Sales'), end: old.length }]
  const ordered = await provider.select(old + ' A rose. B grew. C fell. Earlier.', '', undefined, { length: old.length, slots })
  assert.deepEqual(ordered.claims, [sale, ...fresh])

  const prefix = 'The bureau reported sales rose...'
  const report = prefix + ' and A, B, C and D fell.'
  const extensions = ['A', 'B', 'C', 'D'].map(name => ({ excerpt: report, claim: name + ' fell.' }))
  const original = { excerpt: 'sales rose', claim: sale.claim }
  claims = [...extensions, original]
  const attributed = await provider.select(report, '', undefined, held(prefix))
  assert.deepEqual(attributed.claims, [...extensions.slice(0, 3), original])
})

test('new facts can quote a held attribution without losing a selection slot', async t => {
  const report = 'Reuters reported yesterday that sales increased...'
  const full = report + ' and profits fell.'
  const claims = [
    { excerpt: report, claim: 'Reuters reported yesterday that sales increased.' },
    { excerpt: full, claim: 'Reuters reported yesterday that profits fell.' }
  ]
  t.mock.method(globalThis, 'fetch', async () => {
    const text = JSON.stringify({ ready: true, claims, unfinished: '' })
    return Response.json({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  })
  const held = { length: report.length, slots: [{ start: 0, end: report.length }] }
  const result = await openAIProvider('test').select(full, '', undefined, held)
  assert.deepEqual(result.claims, claims)
})

test('the model can hold only an exact unfinished suffix and cannot research part of it early', async t => {
  const current = 'The school is open. Costs fell by'
  const complete = { excerpt: 'The school is open.', claim: 'The school is open.' }
  const premature = { excerpt: 'Costs fell', claim: 'Costs fell.' }
  const answers = [
    { ready: true, claims: [complete, premature], unfinished: 'Costs fell by' },
    { ready: false, claims: [], unfinished: 'Unspoken words' },
    { ready: 'true', claims: [complete], unfinished: '' },
    { ready: true, claims: [complete], unfinished: '' }
  ]
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answers.shift()) }] }]
  }))
  const provider = openAIProvider('test')
  assert.deepEqual(await provider.select(current, ''), { ready: false, claims: [complete], unfinished: 'Costs fell by' })
  await assert.rejects(provider.select(current, ''), /Invalid claim selection/)
  await assert.rejects(provider.select(current, ''), /Invalid claim selection/)
  const ready = await provider.select(complete.excerpt, '')
  assert.equal(ready.ready, true)
})
