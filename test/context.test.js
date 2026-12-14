import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Conversation } from '../server/context.js'
import { openAIProvider } from '../server/provider.js'

test('older scope and distinctive terms surface beyond the recent window in speech order', () => {
  const context = new Conversation()
  context.add('Please take a seat. Here means Australia.', ['Here means Australia.', 'Invented.'])
  context.add('The Swan River runs through Perth.')
  for (let i = 0; i < 500; i++) context.add('Museum schedule and prices for exhibition ' + i)
  context.add('Back to the Swan River.')
  const previous = context.before('What about its tributaries here?')
  assert.match(previous, /Here means Australia\.\nThe Swan River runs through Perth\./)
  assert.match(previous, /Back to the Swan River\.$/)
  assert.doesNotMatch(previous, /Invented|exhibition 120\b/)
  assert.ok(previous.length < 14000)
  context.clear()
  assert.equal(context.before('Swan River'), '')
})

test('the most recent subject survives a single oversized turn', () => {
  const context = new Conversation()
  context.add('An aside. '.repeat(750) + 'Back to Lake Hillier.')
  assert.match(context.before('It looks pink.'), /Back to Lake Hillier\.$/)
})

test('each check gets just its own verbatim context and the resolved claim', async t => {
  const setting = '“here” means Australia.'
  const subject = 'We are talking about “salt lakes”.'
  const other = 'The museum is in Perth.'
  const previous = [setting, 'Welcome everyone.', subject, other].join('\n')
  const lake = 'I heard they can look pink here.'
  const museum = 'The museum opened in 2002.'
  const current = lake + ' ' + museum
  const answer = {
    ready: true, unfinished: '', background: ['The museum', 'Imaginary museum'],
    claims: [
      { excerpt: lake, claim: 'Salt lakes in Australia can look pink.', context: ['Here means Australia.', '"salt lakes"', 'invented', setting, lake] },
      { excerpt: museum, claim: 'The museum in Perth opened in 2002.', context: [other] }
    ].map(item => ({ ...item, basis: 'public_record', followUpTo: '', retry: false, paused: false, occurrence: 1 }))
  }
  const checks = []
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body)
    const input = JSON.parse(request.input)
    const output = []
    let text = JSON.stringify(answer)
    if (request.tools) {
      checks.push(input)
      output.push({ type: 'web_search_call', status: 'completed' })
      text = 'unclear\nNo data is available.'
    }
    output.push({ type: 'message', content: [{ type: 'output_text', text }] })
    return Response.json({ status: 'completed', output })
  })
  const provider = openAIProvider('test')
  const { claims, background } = await provider.select(current, previous)
  assert.deepEqual(background, ['The museum'])
  const heardOn = '2026-03-01'
  for (const { claim, excerpt, context } of claims) {
    await provider.verify(claim, undefined, heardOn, { excerpt, context })
  }
  assert.deepEqual(checks, [
    { claim: answer.claims[0].claim, heardOn, excerpt: lake, context: [setting, '“salt lakes”'] },
    { claim: answer.claims[1].claim, heardOn, excerpt: museum, context: [other] }
  ])
})
