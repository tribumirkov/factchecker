import { createServer } from 'node:http'
import { createAccounts } from '../../server/accounts.js'
import { openStore } from '../../server/store.js'
import { setTimeout } from 'node:timers/promises'
import { createApp } from '../../server/index.js'

const excerpt = 'The House has 435 seats.'
const explanation = 'Federal law sets 435 full-voting seats.'
const detail = 'All of them in one state.'
// Put the qualification beyond the old 250-character summary cutoff.
const qualified = 'The speaker referred to the allocation of voting seats in the United States House of Representatives ' +
  'among states after the census, including both large and small states, and made this assertion about ' +
  'the distribution of seats for the current term. All 435 House seats belong to one state.'
const provider = {
  async transcribe(wav) {
    if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.readUInt32LE(24) !== 24000) {
      throw new Error('Expected 24 kHz WAV')
    }
    // The test microphone sends a longer tone for the second phrase.
    return wav.readUInt32LE(40) > 3 * 24000 * 2 ? detail : excerpt
  },

  async select(text, _previous, _signal, issued) {
    if (text === detail && issued[0]?.claim === excerpt) {
      return { ready: true, claims: [{ claim: qualified, excerpt: text, followUpTo: issued[0].id }], unfinished: '' }
    }
    return { ready: true, claims: [{ claim: text, excerpt: text }], unfinished: '' }
  },

  async summarize(checks) {
    if (checks.length === 1 && checks[0].excerpt === excerpt) {
      return 'The legal size of the House matches the reported seat count.'
    }
    if (checks.length === 2 && checks[0].excerpt === excerpt && checks[1].excerpt === qualified) {
      return 'The House seat count was accurate, but the distribution was wrong.'
    }
    if (checks.map(check => check.status).join() === 'contradicted,supported,unclear') {
      return 'School counts matched records, but the city overstated park openings and growth remains uncertain.'
    }
    throw new Error('Unexpected summary input')
  },

  async verify(claim, signal) {
    await setTimeout(1700, undefined, { signal })
    if (claim === qualified) {
      return {
        status: 'contradicted', explanation: 'Seats are apportioned among states.',
        sources: [{ title: 'Apportionment', url: 'https://www.census.gov/', offset: 35 }]
      }
    }
    return {
      status: 'supported',
      explanation,
      sources: [{
        title: 'U.S. House of Representatives',
        url: 'https://www.house.gov/the-house-explained',
        offset: explanation.length
      }]
    }
  }
}

createApp().listen(4174, '127.0.0.1')
createApp({ provider }).listen(4175, '127.0.0.1')

// Loopback-only identity provider lets each browser select a different synthetic account.
const origin = 'http://127.0.0.1:4176'
const accounts = createAccounts({
  origin, store: openStore(':memory:'),
  google: {
    async authorizationURL({ state }) {
      return 'http://127.0.0.1:4177/?state=' + state
    },
    async verify(url) {
      const code = url.searchParams.get('code')
      if (!code) throw new Error('Cancelled')
      return { subject: 'google:' + code }
    }
  }
})
createApp({ provider, accounts }).listen(4176, '127.0.0.1')
createServer((request, response) => {
  const state = new URL(request.url, origin).searchParams.get('state')
  response.writeHead(200, { 'Content-Type': 'text/html' }).end(`
    <form action="${origin}/auth/google/callback">
      <input type="hidden" name="state" value="${encodeURIComponent(state)}">
      <label>Test account <input name="code"></label>
      <button>Continue</button>
    </form>`)
}).listen(4177, '127.0.0.1')
