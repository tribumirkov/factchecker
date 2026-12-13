import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { openAIProvider } from '../../server/provider.js'

// Keep paid model calls out of automatic test discovery and the offline suite.
describe('live claim selection', { skip: process.env.LIVE_SELECTION !== '1' }, () => {
  const provider = openAIProvider(process.env.OPENAI_API_KEY, process.env.FACTCHECKER_MODEL_PROFILE)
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

  test('a local possibility qualifies even when followed by emphasis', async () => {
    const text = 'The sky over Tromsø can turn green, that is a fact.'
    const { claims, unfinished } = await select(text)
    assert.equal(unfinished, '')
    assert.equal(claims.length, 1)
    assert.ok(text.includes(claims[0].excerpt))
    for (const detail of [/sky/i, /Tromsø/i, /can|may|possible/i, /green/i]) {
      assert.match(claims[0].claim, detail)
    }
    assert.doesNotMatch(claims[0].claim, /a fact/i)
  })

  test('a private anecdote and a conversational answer give no public claim', async () => {
    const { claims, unfinished } = await select('За рођендан. Шта је то? Шал.', 'Показујем вам шта сам добио од сестре.')
    assert.deepEqual(claims, [])
    assert.equal(unfinished, '')
  })

  test('a public fact survives an unrelated personal story in the original script', async () => {
    const text = 'Добио сам свеску за рођендан. Аустрија има два милиона становника.'
    const { claims } = await select(text)
    assert.equal(claims.length, 1)
    assert.match(claims[0].excerpt, /^Аустрија има два милиона становника/)
    assert.match(claims[0].claim, /Аустрија/)
    assert.match(claims[0].claim, /(?:два|2) милиона/)
    assert.doesNotMatch(JSON.stringify(claims), /свеску|рођендан/)
  })

  test('a language switch keeps both public claims and the scope of a superlative', async () => {
    const first = 'Ватикан има најмање становника од свих држава у Европи.'
    const second = 'La torre Eiffel è alta trecento metri.'
    const { claims } = await select(first + ' ' + second)
    assert.equal(claims.length, 2)
    assert.ok(first.includes(claims[0].excerpt))
    assert.match(claims[0].claim, /најмањ.*Европ/iu)
    assert.ok(second.includes(claims[1].excerpt))
    assert.match(claims[1].claim, /Eiffel.*(trecento|300) metri/i)
  })

  test('private facts stay out of public research even when stated confidently', async () => {
    const { claims } = await select('It is a fact that my sister gave me a blue scarf for my birthday.')
    assert.deepEqual(claims, [])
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

  test('a repeated future event testable by science is one ready claim with its time intact', async () => {
    const statement = 'Our Sun will go supernova tomorrow.'
    const { claims, ready, unfinished } = await select(statement + ' ' + statement, statement)
    assert.equal(claims.length, 1)
    assert.equal(ready, true)
    assert.equal(unfinished, '')
    assert.ok(statement.includes(claims[0].excerpt))
    for (const field of [claims[0].excerpt, claims[0].claim]) {
      assert.match(field, /sun/i)
      assert.match(field, /supernova/i)
      assert.match(field, /tomorrow/i)
    }
  })

  test('a published schedule can be checked even when the outcome is still open', async () => {
    const { claims } = await select('The home team will win. The league scheduled the final for next Sunday.')
    assert.equal(claims.length, 1)
    assert.match(claims[0].claim, /league/i)
    assert.match(claims[0].claim, /next Sunday/i)
    assert.doesNotMatch(claims[0].claim, /win/i)
  })

  test('a question, preference and open forecast make no assertion to check', async () => {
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
