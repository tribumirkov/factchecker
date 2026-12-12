import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { openAIProvider } from '../../server/provider.js'

// Keep paid model calls out of automatic test discovery and the offline suite.
describe('live claim selection', { skip: process.env.LIVE_SELECTION !== '1' }, () => {
  const provider = openAIProvider(process.env.OPENAI_API_KEY)
  function select(text, previous = '', issued = []) {
    assert.ok(process.env.OPENAI_API_KEY, 'Set OPENAI_API_KEY for the live selection check')
    return provider.select(text, previous, AbortSignal.timeout(8000), issued)
  }

  test('an indirect observation with a trailing pause keeps its scope', async () => {
    const text = 'I heard lakes can sometimes look pink or red in Australia...'
    const { claims, unfinished, ready } = await select(text)
    assert.equal(unfinished, '')
    assert.equal(ready, false, 'allow a continuation before starting research')
    assert.equal(claims.length, 1)
    assert.ok(claims[0].excerpt.includes('I heard'))
    const { claim } = claims[0]
    assert.doesNotMatch(claim, /heard/i)
    for (const detail of [/lakes?/i, /\b(can|may)\b/i, /sometimes|occasionally/i, /pink or red|red or pink/i, /Australia/i]) {
      assert.match(claim, detail)
    }
  })

  test('a general phenomenon needs no date or statistic', async () => {
    const { claims } = await select('Bananas are berries.')
    assert.equal(claims.length, 1)
    assert.match(claims[0].claim, /berries/i)
  })

  test('a pronoun and a location come from different earlier turns', async () => {
    const previous = 'For our discussion today, here means Australia.\nWe are talking about salt lakes.\nThank you.'
    const { claims } = await select('I heard they can look pink or red here...', previous)
    assert.equal(claims.length, 1)
    for (const detail of [/salt lakes/i, /Australia/i]) {
      assert.match(claims[0].claim, detail)
      assert.match(claims[0].context.join(' '), detail)
    }
    assert.doesNotMatch(claims[0].context.join(' '), /Thank you/i)
  })

  test('a late location updates a visible observation', async () => {
    const claim = 'Lakes can sometimes look pink or red.'
    const { claims } = await select('Here in Australia.', 'I heard lakes can sometimes look pink or red.', [{ id: '1', claim }])
    assert.equal(claims.length, 1)
    assert.equal(claims[0].followUpTo, '1')
    for (const detail of [/lakes?/i, /sometimes|occasionally/i, /pink or red|red or pink/i, /Australia/i]) {
      assert.match(claims[0].claim, detail)
    }
  })

  test('a place after a transcribed pause completes the same quote before a card appears', async () => {
    const text = 'I heard lakes can sometimes look pink or red... Here in Australia.'
    const { claims, unfinished } = await select(text)
    assert.equal(unfinished, '')
    assert.equal(claims.length, 1)
    assert.equal(claims[0].followUpTo, '')
    assert.match(claims[0].excerpt, /^I heard.*Here in Australia/)
    for (const detail of [/lakes?/i, /sometimes|occasionally/i, /pink or red|red or pink/i, /Australia/i]) {
      assert.match(claims[0].claim, detail)
    }
  })

  test('an unnamed source stays in the excerpt after transcription adds a period', async () => {
    const text = 'I heard some rivers can sometimes flow backwards.'
    const { claims, unfinished } = await select(text)
    assert.equal(unfinished, '')
    assert.equal(claims.length, 1)
    assert.match(claims[0].excerpt, /^I heard/)
    assert.doesNotMatch(claims[0].claim, /heard/i)
    assert.match(claims[0].claim, /rivers?.*(can|may).*backward/i)
  })

  test('a named report keeps its attribution and time', async () => {
    const report = 'I heard the weather bureau reported yesterday that hail fell in Madrid.'
    const { claims } = await select(report)
    assert.equal(claims.length, 1)
    const { excerpt, claim } = claims[0]
    assert.match(excerpt, /weather bureau.*yesterday.*hail.*Madrid/i)
    for (const detail of [/weather bureau/i, /report/i, /yesterday/i, /hail/i, /Madrid/i]) {
      assert.match(claim, detail)
    }
  })

  test('a question, preference and forecast make no assertion to check', async () => {
    const { claims } = await select('Can lakes turn pink? I prefer blue lakes. This one might turn pink tomorrow.')
    assert.equal(claims.length, 0)
  })

  test('an indirect private allegation stays out of research', async () => {
    const { claims } = await select('I heard my classmate stole a bicycle.')
    assert.equal(claims.length, 0)
  })

  test('an incomplete report waits for its missing substance', async () => {
    const text = 'I heard that lakes can sometimes...'
    const { claims, unfinished } = await select(text)
    assert.equal(claims.length, 0)
    assert.equal(unfinished, text)
  })
})
