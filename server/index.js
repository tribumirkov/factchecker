import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { pathToFileURL } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { configuredAccounts, json } from './accounts.js'
import { frameBytes } from './audio.js'
import { openAIProvider } from './provider.js'
import { liveSession } from './session.js'
import { listeningId } from './store.js'
import { createSummaries, isLoopback } from './summary.js'

const root = new URL('../', import.meta.url)
const assets = new Map([
  ['/', ['client/index.html', 'text/html']],
  ['/privacy', ['client/privacy.html', 'text/html']],
  ['/terms', ['client/terms.html', 'text/html']],
  ['/google-g.png', ['client/google-g.png', 'image/png']],
  ['/style.css', ['client/style.css', 'text/css']],
  ['/app.js', ['dist/app.js', 'text/javascript']],
  ['/card.js', ['dist/card.js', 'text/javascript']],
  ['/account.js', ['dist/account.js', 'text/javascript']],
  ['/history.js', ['dist/history.js', 'text/javascript']],
  ['/recap.js', ['dist/recap.js', 'text/javascript']],
  ['/local-history.js', ['dist/local-history.js', 'text/javascript']],
  ['/capture.js', ['dist/capture.js', 'text/javascript']],
  ['/pcm.js', ['client/pcm.js', 'text/javascript']]
])

export function createApp({ provider, accounts, tls, revision = 'local' } = {}) {
  const summaries = createSummaries(provider, accounts)
  const assetsByPath = new Map([...assets].map(([url, [path, mime]]) =>
    [url, { body: readFileSync(new URL(path, root)), mime }]))
  const serve = (request, response) => {
    const path = request.url?.split('?')[0]
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Content-Security-Policy',
      "default-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    response.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()')
    if (path === '/history/summary') {
      void summaries.handle(request, response).catch(() => json(response, 503, { ok: false }))
      return
    }
    if (accounts && (path === '/history' || path?.startsWith('/auth/'))) {
      void accounts.handle(request, response, path, digest => {
        for (const socket of sockets.clients) {
          if (socket.digest === digest) socket.terminate()
        }
      }).catch(() => json(response, 503, { ok: false }))
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' }).end()
      return
    }
    if (path === '/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ status: 'ok', revision }))
      return
    }
    if (path === '/config') {
      try {
        const signedIn = Boolean(accounts?.account(request))
        json(response, 200, {
          live: Boolean(provider) && (!accounts || signedIn),
          accounts: Boolean(accounts), signedIn, trialModel: provider?.trialModel
        })
      } catch {
        json(response, 503, { ok: false })
      }
      return
    }
    const asset = assetsByPath.get(path)
    if (!asset) {
      response.writeHead(404).end()
      return
    }
    const type = asset.mime.startsWith('text/') ? asset.mime + '; charset=utf-8' : asset.mime
    response.writeHead(200, { 'Content-Type': type }).end(asset.body)
  }
  const server = tls ? createHttpsServer(tls, serve) : createServer(serve)
  const sockets = new WebSocketServer({ noServer: true, maxPayload: frameBytes, perMessageDeflate: false })
  server.on('upgrade', (request, socket, head) => {
    const [path, query] = (request.url ?? '').split('?')
    const mode = new URLSearchParams(query).get('mode')
    const { origin, host } = request.headers
    const sameOrigin = origin === `https://${host}` || origin === `http://${host}`
    let member
    if (mode === 'live' && accounts && origin === accounts.origin) {
      try { member = accounts.account(request) } catch { /* Deny on storage failure. */ }
    }
    const local = !accounts && isLoopback(host)
    const allowed = mode === 'live' && provider && (member || local)
    const full = sockets.clients.size >= 8
    const duplicate = member && [...sockets.clients].some(client => client.owner === member.owner && client.readyState === WebSocket.OPEN)
    if (path !== '/session' || !sameOrigin || !allowed || full || duplicate) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }

    sockets.handleUpgrade(request, socket, head, connection => {
      let listening
      const claims = new Map()
      const debit = member && ((kind, amount) => accounts.store.take(member.owner, kind, amount, Date.now()))
      if (member) {
        connection.digest = member.digest
        connection.owner = member.owner
      }
      function send(event) {
        if (connection.readyState !== WebSocket.OPEN) return
        if (member && event.type === 'claim') claims.set(event.id, event)
        if (member && event.type === 'result') {
          const claim = claims.get(event.id)
          claims.delete(event.id)
          try {
            listening ??= listeningId(session.startedAt)
            accounts.store.save(member.owner, session.startedAt + claim.atMs, claim.excerpt,
              { ...event, followUp: claim.followUp, interpretation: claim.interpretation }, listening, Number(claim.id))
          } catch {
            connection.send(JSON.stringify({ type: 'notice', message: 'A check could not be saved to history.' }))
          }
        }
        connection.send(JSON.stringify(event))
        if (event.type === 'done') {
          connection.close()
          if (member && listening && !event.interrupted) {
            void summaries.saved(member.owner, listening).catch(() => { /* History can retry. */ })
          }
        }
      }
      const session = liveSession(provider, send, debit, () => connection.readyState === WebSocket.OPEN,
        stage => send({ type: 'activity', stage }),
        counts => send({ type: 'progress', ...counts }))
      const expiry = member && setTimeout(() => connection.terminate(),
        Math.min(member.expires - Date.now(), 61 * 60 * 1000))
      connection.on('error', () => connection.terminate())
      connection.once('close', () => {
        clearTimeout(expiry)
        session.close()
      })
      connection.on('message', (data, isBinary) => {
        if (isBinary) session.audio(data)
        else if (data.toString() === 'stop') session.stop()
      })
      send({ type: 'ready' })
    })
  })
  const heartbeat = setInterval(() => {
    for (const connection of sockets.clients) {
      if (connection.responsive === false) {
        connection.terminate()
        continue
      }
      connection.responsive = false
      connection.once('pong', () => { connection.responsive = true })
      connection.ping()
    }
  }, 15000).unref()
  server.on('close', () => {
    clearInterval(heartbeat)
    for (const connection of sockets.clients) connection.terminate()
    accounts?.close()
  })
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {
    HOST = '127.0.0.1', PORT = '4173', OPENAI_API_KEY, TLS_CERT_FILE, TLS_KEY_FILE, FACTCHECKER_REVISION
  } = process.env
  if (Boolean(TLS_CERT_FILE) !== Boolean(TLS_KEY_FILE)) {
    throw new Error('Set both TLS_CERT_FILE and TLS_KEY_FILE to serve HTTPS.')
  }
  const tls = TLS_CERT_FILE && { cert: readFileSync(TLS_CERT_FILE), key: readFileSync(TLS_KEY_FILE) }
  const provider = OPENAI_API_KEY ? openAIProvider(OPENAI_API_KEY, process.env.FACTCHECKER_MODEL_PROFILE) : undefined
  const local = ['127.0.0.1', 'localhost', '::1'].includes(HOST)
  const accounts = process.env.FACTCHECKER_ORIGIN || process.env.NODE_ENV === 'production' || !local
    ? configuredAccounts(process.env) : undefined
  createApp({ provider, accounts, tls, revision: FACTCHECKER_REVISION }).listen(Number(PORT), HOST, () => {
    console.log(`Factchecker listening on ${tls ? 'https' : 'http'}://${HOST}:${PORT}`)
  })
}
