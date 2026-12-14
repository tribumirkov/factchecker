import { googleIdentity } from './google.js'
import { hash, openStore, sessionSeconds, token } from './store.js'

const challengeSeconds = 600
const minute = 60000
const listeningId = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\/[0-9a-f-]{1,36}$/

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

export function createAccounts({ origin, store, google, now = Date.now }) {
  const secure = origin.startsWith('https://')
  const prefix = secure ? '__Host-fc-' : 'fc-'
  const callback = new URL('/auth/google/callback', origin)
  const pending = new Map()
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
  }
  const timer = setInterval(expire, minute).unref()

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
        if (cursor !== null && !listeningId.test(cursor)) return fail(400)
        return json(response, 200, store.history(session.owner, cursor ?? undefined))
      }
      if (path === '/history' && method === 'PATCH') {
        const { listening, name } = await body(request)
        if (!account(request)) return fail(401)
        if (typeof listening !== 'string' || !listeningId.test(listening) ||
            typeof name !== 'string' || name.length > 120 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) return fail(400)
        if (!store.renameSession(session.owner, listening, name.trim())) return fail(404)
      } else if (path === '/history' && method === 'DELETE') {
        store.clear(session.owner)
      } else if (path === '/auth/logout' && method === 'POST') {
        store.revoke(session.digest)
        disconnect(session.digest)
        cookie(response, 'session', '', 0)
        cookie(response, 'challenge', '', 0)
      } else return fail(405)
      return json(response, 200, { ok: true })
    }

    if (method !== 'GET' || (path !== '/auth/google' && path !== callback.pathname)) return fail(404)
    if (session) return redirect(response, '/')
    const id = read(request, 'challenge')
    if (path === '/auth/google') {
      if (pending.size >= 2000) return fail(429)
      const flow = { verifier: token(), state: token(), nonce: token() }
      try {
        const url = await google.authorizationURL({ ...flow, callback, challenge: hash(flow.verifier) })
        pending.delete(id)
        challenge(response, flow)
        return redirect(response, url)
      } catch { return redirect(response, '/?signin=failed') }
    }
    const entry = pending.get(id)
    const url = new URL(request.url, origin)
    if (entry && entry.expires > now() && url.searchParams.get('state') === entry.state) {
      pending.delete(id)
      try {
        signIn(response, await google.verify(url, entry))
        return redirect(response, '/')
      } catch { /* The browser can restart a rejected or cancelled flow. */ }
    }
    return redirect(response, '/?signin=failed')
  }

  return {
    origin, account, handle, store,
    close() {
      clearInterval(timer)
      pending.clear()
      store.close()
    }
  }
}

export function configuredAccounts(env) {
  const { FACTCHECKER_ORIGIN: origin, FACTCHECKER_DB: database, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = env
  if (!origin || new URL(origin).origin !== origin ||
      !(origin.startsWith('https://') || (env.NODE_ENV !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) ||
      !database || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !env.OPENAI_API_KEY) {
    throw new Error('Set the site origin, database, OpenAI and Google credentials before launch.')
  }
  return createAccounts({
    origin,
    store: openStore(database, {
      minutes: Number(env.DAILY_MINUTES ?? 30), checks: Number(env.DAILY_CHECKS ?? 40),
      siteMinutes: Number(env.SITE_DAILY_MINUTES ?? 600), siteChecks: Number(env.SITE_DAILY_CHECKS ?? 800)
    }),
    google: googleIdentity(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET)
  })
}
