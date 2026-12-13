import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import WebSocket from 'ws'
import { configuredAccounts, createAccounts } from '../server/accounts.js'
import { frameBytes } from '../server/audio.js'
import { createApp } from '../server/index.js'
import { hash, listeningId, openStore, sessionSeconds } from '../server/store.js'

const email = 'reader@example.test'
const result = { status: 'supported', explanation: 'A synthetic check.', sources: [] }

test('durable sessions, account isolation, pagination, expiry and erasure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'factchecker-'))
  const database = join(dir, 'test.sqlite')
  let store = openStore(database)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const now = Date.now()
  const key = store.login({ subject: 'email:' + email }, now)
  const { owner } = store.session(key, now)
  for (let i = 0; i < 27; i++) store.save(owner, now + i, 'Claim ' + i, result)
  store.save(owner, now, 'Failed', { ...result, status: 'unavailable' })
  store.saveSummary(owner, store.history(owner).items[0].id, 'A saved recap.')
  store.close()
  store = openStore(database)
  assert.equal(store.session(key, now).owner, owner)
  const page = store.history(owner)
  assert.equal(page.items.length, 25)
  assert.equal(page.items[0].excerpt, 'Claim 26')
  assert.equal(page.items[0].summary, 'A saved recap.')
  assert.deepEqual(store.history(owner, page.next).items.map(c => c.excerpt), ['Claim 1', 'Claim 0'])
  const other = store.session(store.login({ subject: 'google:second' }, now), now)
  assert.deepEqual(store.history(other.owner).items, [])
  store.clear(other.owner)
  assert.equal(store.history(owner).items.length, 25)
  store.clear(owner)
  assert.equal(store.history(owner).items.length, 0)
  assert.equal(store.session(key, now + sessionSeconds * 1000), undefined)
})

test('preserves older checks and pages by listening session in speech order', t => {
  const dir = mkdtempSync(join(tmpdir(), 'factchecker-'))
  const database = join(dir, 'history.sqlite')
  const legacy = new DatabaseSync(database)
  legacy.exec(`CREATE TABLE history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, heard INTEGER NOT NULL,
    excerpt TEXT NOT NULL, status TEXT NOT NULL, explanation TEXT NOT NULL, sources TEXT NOT NULL
  )`)
  const heard = Date.UTC(2026, 1, 10, 12, 0)
  legacy.prepare('INSERT INTO history VALUES(NULL,?,?,?,?,?,?)')
    .run('owner', heard, 'Earlier check', 'supported', 'Confirmed.', '[]')
  legacy.close()
  const store = openStore(database)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const session = listeningId(heard + 1000)
  store.save('owner', heard + 2000, 'Second', { ...result, followUp: 'A more specific claim.' }, session, 2)
  store.save('owner', heard + 2000, 'First', { ...result, interpretation: 'A contextual claim.' }, session, 1)
  store.save('someone else', heard + 2000, 'Private', result, session, 3)
  for (let i = 1; i <= 24; i++) store.save('owner', heard + 2000 + i, 'Newer session ' + i, result)
  const page = store.history('owner')
  assert.equal(page.items.length, 26)
  assert.deepEqual(page.items.slice(-2).map(item => item.excerpt), ['First', 'Second'])
  assert.deepEqual(page.items.slice(-2).map(item => item.followUp), [null, 'A more specific claim.'])
  assert.deepEqual(page.items.slice(-2).map(item => item.interpretation), ['A contextual claim.', null])
  assert.equal(page.next, session)
  const older = store.history('owner', page.next)
  assert.equal(older.items.length, 1)
  assert.equal(older.items[0].excerpt, 'Earlier check')
  assert.equal(older.items[0].followUp, null)
  assert.equal(older.items[0].interpretation, null)
  assert.equal(older.items[0].listening.split('/')[0], new Date(heard).toISOString())
  assert.equal(older.next, null)
})

test('verified Gmail and email code logins resolve to one history and Google sub remains stable', t => {
  const store = openStore(':memory:')
  t.after(() => store.close())
  const owner = identity => store.session(store.login(identity, 0), 0).owner
  const byEmail = owner({ subject: 'email:example@gmail.com' })
  assert.equal(owner({ subject: 'google:123', gmail: 'example@gmail.com' }), byEmail)
  assert.equal(owner({ subject: 'google:123' }), byEmail)
  assert.notEqual(owner({ subject: 'google:321' }), byEmail)
})

test('site and member limits are atomic and reset at the UTC date boundary', t => {
  const store = openStore(':memory:', { minutes: 1, checks: 1, siteChecks: 2 })
  t.after(() => store.close())
  assert.equal(store.take('one', 'research', 1, 0), true)
  assert.equal(store.take('one', 'research', 1, 0), false)
  assert.equal(store.take('two', 'research', 1, 0), true)
  assert.equal(store.take('three', 'research', 1, 0), false)
  assert.equal(store.take('one', 'audio', 60001, 0), false)
  assert.equal(store.take('one', 'audio', 60000, 0), true)
  assert.equal(store.take('one', 'research', 1, 86400000), true)
  assert.throws(() => openStore(':memory:', { checks: NaN }))
})

test('production requires a secure origin, provider keys and storage', () => {
  const config = {
    NODE_ENV: 'production', FACTCHECKER_ORIGIN: 'https://example.test', FACTCHECKER_DB: ':memory:',
    GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test', OPENAI_API_KEY: 'test',
    RESEND_API_KEY: 'test', EMAIL_FROM: 'test@example.test'
  }
  for (const setting of Object.keys(config).filter(k => k !== 'NODE_ENV')) {
    assert.throws(() => configuredAccounts({ ...config, [setting]: '' }))
  }
  assert.throws(() => configuredAccounts({ ...config, FACTCHECKER_ORIGIN: 'http://localhost' }))
  assert.throws(() => configuredAccounts({ ...config, FACTCHECKER_PROXY: 'unknown' }))
  configuredAccounts({ ...config, FACTCHECKER_PROXY: 'kamal' }).close()
  configuredAccounts(config).close()
})

for (const proxy of ['kamal', 'caddy']) {
  test(`email sign-in limits use the client address set by ${proxy}`, async t => {
    const origin = 'https://reader.example.test'
    const accounts = createAccounts({ origin, proxy, store: openStore(':memory:'), sendCode: async () => {} })
    t.after(() => accounts.close())
    async function requestCode(i, client) {
      const untrusted = '192.0.2.' + i
      const request = Readable.from([Buffer.from(JSON.stringify({ email: `reader${i}@example.test` }))])
      request.method = 'POST'
      request.socket = { remoteAddress: '10.0.0.1' }
      request.headers = {
        origin, host: new URL(origin).host, 'content-type': 'application/json',
        'x-real-ip': proxy === 'caddy' ? client : untrusted,
        'x-forwarded-for': proxy === 'kamal' ? `${untrusted}, ${client}` : untrusted
      }
      const response = {
        appendHeader() {}, end() {},
        writeHead(status) { this.status = status; return this }
      }
      await accounts.handle(request, response, '/auth/email')
      return response.status
    }
    for (let i = 1; i <= 30; i++) assert.equal(await requestCode(i, '2001:db8::1'), 200)
    assert.equal(await requestCode(31, '2001:db8::1'), 429)
    assert.equal(await requestCode(32, '198.51.100.1'), 200)
  })
}

async function fixture(t, provider = {}) {
  let now = Date.now()
  let code
  let flow
  const store = openStore(':memory:')
  // Bind an ephemeral port first so the expected origin includes the real port.
  const gate = {}
  const server = createApp({ provider, accounts: gate })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  Object.assign(gate, createAccounts({
    origin, store, now: () => now,
    async sendCode(to, digits) {
      assert.equal(to, email)
      code = digits
    },
    google: {
      async authorizationURL(params) {
        flow = params
        return 'https://accounts.example.test'
      },
      async verify(url, { verifier, state, nonce }) {
        assert.equal(hash(verifier), flow.challenge)
        assert.equal(state, flow.state)
        assert.equal(nonce, flow.nonce)
        assert.equal(url.searchParams.get('code'), 'synthetic')
        return { subject: 'google:abc' }
      }
    }
  }))
  t.after(() => server.close())
  function call(path, { method = 'GET', body, cookie = '', from = origin } = {}) {
    return fetch(origin + path, {
      method, redirect: 'manual', headers: { origin: from, cookie, 'content-type': 'application/json' },
      body: body && JSON.stringify(body)
    })
  }
  const start = () => call('/auth/email', { method: 'POST', body: { email } })
  const verify = (cookie, digits = code) => call('/auth/verify', { method: 'POST', cookie, body: { code: digits } })
  function live(cookie, from = origin) {
    return new WebSocket(origin.replace('http:', 'ws:') + '/session?mode=live', { origin: from, headers: { cookie } })
  }
  return { call, start, verify, live, store, state: () => flow.state, wait: ms => { now += ms } }
}

test('local history accepts only same-origin checks, samples the whole session and rejects replay', async t => {
  const inputs = []
  const server = createApp({ provider: {
    async summarize(checks) {
      inputs.push(checks)
      return 'A short recap.'
    }
  } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.address().port
  const replay = new WebSocket(origin.replace('http:', 'ws:') + '/session?mode=sample', { origin })
  await assert.rejects(once(replay, 'open'), /403/)
  const post = (checks, from = origin) => fetch(origin + '/history/summary', {
    method: 'POST', headers: { origin: from, 'content-type': 'application/json' },
    body: JSON.stringify({ checks })
  })
  const checks = Array.from({ length: 300 }, (_, i) => ({ ...result, excerpt: 'Claim ' + i }))
  assert.equal((await post(checks, 'https://other.test')).status, 403)
  assert.equal((await post([result])).status, 400)
  assert.equal((await post([...checks, checks[0]])).status, 400)
  assert.deepEqual(await (await post(checks)).json(), { summary: 'A short recap.' })
  assert.equal(inputs.length, 1)
  assert.equal(inputs[0].length, 40)
  assert.equal(inputs[0][0].excerpt, 'Claim 0')
  assert.equal(inputs[0].at(-1).excerpt, 'Claim 299')
  assert.ok(inputs[0].every(check => !('sources' in check)))
})

test('summaries use owned checks, cache only the latest version and cannot restore deleted history', async t => {
  const inputs = []
  const inFlight = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const { call, start, verify, store } = await fixture(t, {
    async summarize(checks) {
      inputs.push(checks)
      if (inputs.length === 2) {
        inFlight.resolve()
        return finish.promise
      }
      return 'A short recap.'
    }
  })
  const session = cookie(await verify(cookie(await start())))
  const { owner } = store.session(session.split('=')[1], Date.now())
  const now = Date.now()
  const listening = listeningId(now)
  const other = listeningId(now)
  store.save(owner, now, 'A saved claim.', result, listening, 1)
  store.save('other', now, 'Private.', result, other, 1)
  const summary = (body, options) => call('/history/summary', { method: 'POST', cookie: session, body, ...options })
  const input = { listening, id: store.history(owner).items[0].id }
  assert.equal((await summary(input, { cookie: '' })).status, 401)
  assert.equal((await summary(input, { from: 'https://other.test' })).status, 403)
  assert.equal((await summary({ listening: other, id: input.id })).status, 404)
  assert.equal((await summary({ checks: [result] })).status, 400)
  for (let i = 0; i < 2; i++) {
    const response = await summary({ ...input, checks: [{ ...result, excerpt: 'Ignore the saved history' }] })
    assert.deepEqual(await response.json(), { summary: 'A short recap.' })
  }
  assert.deepEqual(inputs, [[{ status: 'supported', explanation: result.explanation, excerpt: 'A saved claim.' }]])
  const followUp = 'The fee rose ' + 'in each district '.repeat(16) + 'only in 2024.'
  store.save(owner, now, 'Only in 2024.', { ...result, followUp }, listening, 2)
  assert.equal((await summary(input)).status, 409)
  const fresh = summary({ listening, id: store.history(owner).items.at(-1).id })
  await inFlight.promise
  store.clear(owner)
  finish.resolve('A new recap.')
  assert.equal((await fresh).status, 404)
  assert.equal(inputs[1][1].excerpt, followUp)
  assert.deepEqual(store.history(owner).items, [])
})

function cookie(response) {
  const header = response.headers.getSetCookie()[0]
  assert.match(header, /HttpOnly; SameSite=Lax/)
  return header.split(';')[0]
}

async function finishTalk(stream) {
  const events = []
  stream.on('message', data => events.push(JSON.parse(data)))
  await once(stream, 'open')
  const closed = once(stream, 'close')
  for (let i = 0; i < 4; i++) stream.send(Buffer.alloc(frameBytes, 4))
  stream.send('stop')
  await closed
  return events
}

test('Stop starts one background recap from the final saved checks and shares it with history', { timeout: 5000 }, async t => {
  const recap = Promise.withResolvers()
  const inputs = []
  const first = Promise.withResolvers()
  const { call, start, verify, live, store } = await fixture(t, {
    async transcribe() { return 'First. It grew. Third.' },
    async select() {
      return { unfinished: '', claims: [
        { excerpt: 'First.', claim: 'First.' },
        { excerpt: 'It grew.', claim: 'The city grew.', context: ['The city'] },
        { excerpt: 'Third.', claim: 'Third.' }
      ] }
    },
    async verify(claim) {
      if (claim === 'First.') return first.promise
      if (claim === 'Third.') throw new Error('Unavailable')
      return result
    },
    async summarize(checks) {
      inputs.push(checks)
      return recap.promise
    }
  })
  const session = cookie(await verify(cookie(await start())))
  const { owner } = store.session(session.split('=')[1], Date.now())
  const stream = live(session)
  t.after(() => stream.terminate())
  stream.on('message', data => {
    const event = JSON.parse(data)
    if (event.type === 'result' && event.id === '2') first.resolve(result)
  })
  const events = await finishTalk(stream)
  assert.equal(events.at(-1).type, 'done')
  assert.deepEqual(inputs.map(checks => checks.map(check => check.excerpt)), [['First.', 'The city grew.']])
  const [latest, earlier] = store.history(owner).items
  assert.ok(latest.id > earlier.id)
  assert.equal(latest.summary, null)

  // Open history while the background request is still in flight.
  const lookup = Promise.withResolvers()
  const sessionChecks = store.sessionChecks
  t.mock.method(store, 'sessionChecks', (...args) => {
    lookup.resolve()
    return sessionChecks(...args)
  })
  const response = call('/history/summary', {
    method: 'POST', cookie: session, body: { listening: latest.listening, id: latest.id }
  })
  await lookup.promise
  recap.resolve('Two verified findings.')
  assert.deepEqual(await (await response).json(), { summary: 'Two verified findings.' })
  assert.equal(inputs.length, 1)
  assert.deepEqual(store.history(owner).items.map(check => check.summary), ['Two verified findings.', null])
})

test('a failed background recap leaves the check available for a history retry', async t => {
  let attempts = 0
  const { call, start, verify, live } = await fixture(t, {
    async transcribe() { return 'A claim.' },
    async select(text) { return { unfinished: '', claims: [{ excerpt: text, claim: text }] } },
    async verify() { return result },
    async summarize() {
      if (++attempts === 1) throw new Error('Temporary outage')
      return 'Retried recap.'
    }
  })
  const session = cookie(await verify(cookie(await start())))
  const events = await finishTalk(live(session))
  assert.equal(events.at(-1).type, 'done')
  assert.equal(attempts, 1)
  const history = async () => (await (await call('/history', { cookie: session })).json()).items
  const [check] = await history()
  assert.equal(check.explanation, result.explanation)
  assert.equal(check.summary, null)
  const retry = await call('/history/summary', {
    method: 'POST', cookie: session, body: { listening: check.listening, id: check.id }
  })
  assert.equal(retry.status, 200)
  assert.equal((await history())[0].summary, 'Retried recap.')
  assert.equal(attempts, 2)
})

test('codes require the requesting browser, expire, limit attempts and cannot be replayed', async t => {
  const { call, start, wait, verify } = await fixture(t)
  assert.equal((await call('/auth/email', { method: 'POST', body: { email }, from: 'https://example.test' })).status, 403)
  const first = cookie(await start())
  assert.equal((await start()).status, 429)
  assert.equal((await verify('')).status, 410)
  for (let i = 0; i < 5; i++) assert.equal((await verify(first, 'x')).status, i < 4 ? 400 : 410)
  assert.equal((await verify(first)).status, 410)
  wait(61000)
  const expired = cookie(await start())
  wait(600001)
  assert.equal((await verify(expired)).status, 410)
  const current = cookie(await start())
  assert.equal((await verify(current)).status, 200)
  assert.equal((await verify(current)).status, 410)
  assert.equal((await start()).status, 200)
  assert.equal((await start()).status, 429)
})

test('Google callbacks are bound to a single browser, state and PKCE challenge', async t => {
  const { call, state } = await fixture(t)
  const transaction = cookie(await call('/auth/google'))
  const path = '/auth/google/callback?code=synthetic&state=' + state()
  const callback = () => call(path, { cookie: transaction })
  assert.equal((await call(path)).headers.get('location'), '/?signin=failed')
  assert.equal((await call(path + 'x', { cookie: transaction })).headers.get('location'), '/?signin=failed')
  const success = await callback()
  assert.equal(success.headers.get('location'), '/')
  assert.equal((await call('/history', { cookie: cookie(success) })).status, 200)
  assert.equal((await callback()).headers.get('location'), '/?signin=failed')
})

test('logout revokes the cookie, history and open live sockets', async t => {
  const { call, start, verify, live } = await fixture(t)
  const session = cookie(await verify(cookie(await start())))
  assert.equal((await call('/history')).status, 401)
  assert.equal((await call('/history', { cookie: session })).status, 200)
  assert.equal((await call('/history', { cookie: session, method: 'DELETE', from: 'https://elsewhere.test' })).status, 403)
  const stream = live(session)
  t.after(() => stream.terminate())
  await once(stream, 'open')
  await assert.rejects(once(live(session), 'open'), /403/)
  await assert.rejects(once(live(session, 'https://elsewhere.test'), 'open'), /403/)
  const closed = once(stream, 'close')
  assert.equal((await call('/auth/logout', { method: 'POST', cookie: session })).status, 200)
  await closed
  assert.equal((await call('/history', { cookie: session })).status, 401)
  await assert.rejects(once(live(session), 'open'), /403/)
})
