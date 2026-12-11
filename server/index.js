import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { pathToFileURL } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { frameBytes } from './audio.js'
import { openAIProvider } from './provider.js'
import { liveSession, sampleSession } from './session.js'

const root = new URL('../', import.meta.url)
const fixture = JSON.parse(readFileSync(new URL('./sample-town-hall.json', import.meta.url), 'utf8'))
const assets = new Map([
  ['/', ['client/index.html', 'text/html']],
  ['/style.css', ['client/style.css', 'text/css']],
  ['/app.js', ['dist/app.js', 'text/javascript']],
  ['/capture.js', ['dist/capture.js', 'text/javascript']],
  ['/pcm.js', ['client/pcm.js', 'text/javascript']]
])

export function createApp({ provider, tls, revision = 'local' } = {}) {
  const assetsByPath = new Map([...assets].map(([url, [path, mime]]) =>
    [url, { body: readFileSync(new URL(path, root)), mime }]))
  const serve = (request, response) => {
    const path = request.url?.split('?')[0]
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Content-Security-Policy',
      "default-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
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
      response.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ live: Boolean(provider) }))
      return
    }
    const asset = assetsByPath.get(path)
    if (!asset) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'Content-Type': `${asset.mime}; charset=utf-8` }).end(asset.body)
  }
  const server = tls ? createHttpsServer(tls, serve) : createServer(serve)
  const sockets = new WebSocketServer({ noServer: true, maxPayload: frameBytes, perMessageDeflate: false })
  server.on('upgrade', (request, socket, head) => {
    const [path, query] = (request.url ?? '').split('?')
    const mode = new URLSearchParams(query).get('mode')
    const { origin, host } = request.headers
    const sameOrigin = origin === `https://${host}` || origin === `http://${host}`
    const allowed = mode === 'sample' || (mode === 'live' && provider)
    if (path !== '/session' || !sameOrigin || !allowed || sockets.clients.size >= 8) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }

    sockets.handleUpgrade(request, socket, head, connection => {
      function send(event) {
        if (connection.readyState !== WebSocket.OPEN) return
        connection.send(JSON.stringify(event))
        if (event.type === 'done') connection.close()
      }
      const session = mode === 'sample' ? sampleSession(fixture.turns, send) : liveSession(provider, send)
      connection.on('error', () => connection.terminate())
      connection.once('close', () => session.close())
      connection.on('message', (data, isBinary) => {
        if (isBinary) session.audio?.(data)
        else if (data.toString() === 'stop') session.stop?.()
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
  server.on('close', () => clearInterval(heartbeat))
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {
    HOST = '127.0.0.1', PORT = '4173', OPENAI_API_KEY, TLS_CERT_FILE, TLS_KEY_FILE, FACTCHECKER_REVISION
  } = process.env
  if (Boolean(TLS_CERT_FILE) !== Boolean(TLS_KEY_FILE)) {
    throw new Error('Set both TLS_CERT_FILE and TLS_KEY_FILE to serve HTTPS.')
  }
  if (OPENAI_API_KEY && (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1', '::1'].includes(HOST))) {
    throw new Error('Unrestricted live listening requires a loopback development server.')
  }
  const tls = TLS_CERT_FILE && { cert: readFileSync(TLS_CERT_FILE), key: readFileSync(TLS_KEY_FILE) }
  const provider = OPENAI_API_KEY ? openAIProvider(OPENAI_API_KEY) : undefined
  createApp({ provider, tls, revision: FACTCHECKER_REVISION }).listen(Number(PORT), HOST, () => {
    console.log(`Factchecker listening on ${tls ? 'https' : 'http'}://${HOST}:${PORT}`)
  })
}
