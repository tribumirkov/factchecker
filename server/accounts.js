import { randomInt, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { googleIdentity } from './google.js'
import { hash, openStore, sessionSeconds, token } from './store.js'

const challengeSeconds = 600
const minute = 60000

export function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
}

export async function body(request, maxBytes = 1024) {
  if (request.headers['content-type'] !== 'application/json') return {}
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxBytes) return {}
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()) ?? {} } catch { return {} }
}

function redirect(response, location) {
  response.writeHead(303, { Location: location }).end()
}

export function createAccounts({ origin, store, google, sendCode, now = Date.now, proxy = 'caddy' }) {
  const secure = origin.startsWith('https://')
  const prefix = secure ? '__Host-fc-' : 'fc-'
  const callback = new URL('/auth/google/callback', origin)
  const pending = new Map()
  const sends = new Map()
  const cooldown = new Map()
  const read = (request, name) => request.headers.cookie?.split(/;\s*/)
    .find(pair => pair.startsWith(prefix + name + '='))?.split('=')[1]
  function cookie(response, name, value, seconds) {
    response.appendHeader('Set-Cookie', prefix + name + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
      seconds + (secure ? '; Secure' : ''))
  }

  function account(request) {
    return store.session(read(request, 'session'), now())
  }

  function challenge(response, data) {
    const id = token()
    pending.set(id, { ...data, expires: now() + challengeSeconds * 1000 })
    cookie(response, 'challenge', id, challengeSeconds)
  }

  function signIn(response, identity) {
    cookie(response, 'session', store.login(identity, now()), sessionSeconds)
    cookie(response, 'challenge', '', 0)
  }

  // The single app process owns short-lived challenges. A restart invalidates them.
  function expire() {
    const time = now()
    for (const [key, value] of pending) if (value.expires <= time) pending.delete(key)
    for (const [key, until] of cooldown) if (until <= time) cooldown.delete(key)
    for (const [key, timestamps] of sends) {
      if (timestamps.at(-1) <= time - 60 * minute) sends.delete(key)
    }
  }
  const timer = setInterval(expire, minute).unref()

  function allowEmail(address, ip) {
    const time = now()
    if (cooldown.get(address) > time) return false
    const limits = [[address, 5], ['ip:' + ip, 30], ['all', 300]]
    for (const [key, limit] of limits) {
      const times = (sends.get(key) ?? []).filter(t => t > time - 60 * minute)
      if (times.length >= limit) return false
    }
    cooldown.set(address, time + minute)
    for (const [key] of limits) {
      sends.set(key, [...(sends.get(key) ?? []).filter(t => t > time - 60 * minute), time])
    }
    return true
  }

  async function handle(request, response, path, disconnect) {
    const method = request.method
    const fail = status => json(response, status, { ok: false })
    if (request.headers.host !== new URL(origin).host || (method !== 'GET' && request.headers.origin !== origin)) {
      return fail(403)
    }
    const session = account(request)
    if (path === '/history' || path === '/auth/logout') {
      if (!session) return fail(401)
      if (path === '/history' && method === 'GET') {
        const cursor = new URL(request.url, origin).searchParams.get('before')
        if (cursor !== null && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\/[0-9a-f-]{1,36}$/.test(cursor)) return fail(400)
        return json(response, 200, store.history(session.owner, cursor ?? undefined))
      }
      if (path === '/history' && method === 'DELETE') {
        store.clear(session.owner)
      } else if (path === '/auth/logout' && method === 'POST') {
        store.revoke(session.digest)
        disconnect(session.digest)
        cookie(response, 'session', '', 0)
        cookie(response, 'challenge', '', 0)
      } else return fail(405)
      return json(response, 200, { ok: true })
    }

    if (session) return method === 'GET' ? redirect(response, '/') : fail(409)
    const id = read(request, 'challenge')
    const entry = pending.get(id)
    const valid = entry && entry.expires > now()
    if (path === '/auth/email' && method === 'POST') {
      const { email } = await body(request)
      const address = typeof email === 'string' ? email.trim().toLowerCase() : ''
      if (address.length > 254 || !/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(address)) return fail(400)
      // Only a private listener behind one trusted proxy may use these headers.
      // Caddy replaces X-Real-IP. Kamal writes its peer last in X-Forwarded-For.
      const peer = proxy === 'kamal'
        ? request.headers['x-forwarded-for']?.split(',').at(-1)?.trim()
        : request.headers['x-real-ip']
      const ip = secure && isIP(peer ?? '') ? peer : request.socket.remoteAddress
      if (!allowEmail(address, ip)) return fail(429)
      const code = String(randomInt(1000000)).padStart(6, '0')
      await sendCode(address, code)
      pending.delete(id)
      challenge(response, { address, code, tries: 5 })
      return json(response, 200, { ok: true })
    }
    if (path === '/auth/verify' && method === 'POST') {
      const { code } = await body(request)
      if (!valid || !entry.code || pending.get(id) !== entry || entry.expires <= now()) return fail(410)
      entry.tries--
      if (entry.tries <= 0) pending.delete(id)
      if (typeof code !== 'string' || !/^\d{6}$/.test(code) ||
          !timingSafeEqual(Buffer.from(code), Buffer.from(entry.code))) return fail(entry.tries ? 400 : 410)
      pending.delete(id)
      cooldown.delete(entry.address)
      signIn(response, { subject: 'email:' + entry.address })
      return json(response, 200, { ok: true })
    }
    if (path === '/auth/google' && method === 'GET') {
      if (pending.size >= 2000) return fail(429)
      const flow = { verifier: token(), state: token(), nonce: token() }
      try {
        const url = await google.authorizationURL({ ...flow, callback, challenge: hash(flow.verifier) })
        pending.delete(id)
        challenge(response, flow)
        return redirect(response, url)
      } catch { return redirect(response, '/?signin=failed') }
    }
    if (path === callback.pathname && method === 'GET') {
      const url = new URL(request.url, origin)
      if (valid && entry.state && url.searchParams.get('state') === entry.state) {
        pending.delete(id)
        try {
          signIn(response, await google.verify(url, entry))
          return redirect(response, '/')
        } catch { /* The browser can restart a rejected or cancelled flow. */ }
      }
      return redirect(response, '/?signin=failed')
    }
    return fail(404)
  }

  return {
    origin, account, handle, store,
    close() {
      clearInterval(timer)
      pending.clear()
      sends.clear()
      cooldown.clear()
      store.close()
    }
  }
}

export function configuredAccounts(env) {
  const {
    FACTCHECKER_ORIGIN: origin, FACTCHECKER_DB: database, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
    RESEND_API_KEY, EMAIL_FROM
  } = env
  const proxy = env.FACTCHECKER_PROXY ?? 'caddy'
  if (!['caddy', 'kamal'].includes(proxy)) throw new Error('Unsupported Factchecker proxy')
  if (!origin || new URL(origin).origin !== origin ||
      !(origin.startsWith('https://') || (env.NODE_ENV !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) ||
      !database || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !RESEND_API_KEY || !EMAIL_FROM || !env.OPENAI_API_KEY) {
    throw new Error('Set the site origin, database, OpenAI, Google and email credentials before launch.')
  }
  return createAccounts({
    origin,
    proxy,
    store: openStore(database, {
      minutes: Number(env.DAILY_MINUTES ?? 30), checks: Number(env.DAILY_CHECKS ?? 40),
      siteMinutes: Number(env.SITE_DAILY_MINUTES ?? 600), siteChecks: Number(env.SITE_DAILY_CHECKS ?? 800)
    }),
    google: googleIdentity(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET),
    async sendCode(to, code) {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST', signal: AbortSignal.timeout(10000), redirect: 'error',
        headers: { Authorization: 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: EMAIL_FROM, to: [to], subject: 'Sign in to Factchecker',
          text: 'Your Factchecker code is ' + code + '. It expires in 10 minutes. Do not share it. If you did not request it, ignore this email.'
        })
      })
      await response.body?.cancel()
      if (!response.ok) throw new Error('Email delivery failed')
    }
  })
}
