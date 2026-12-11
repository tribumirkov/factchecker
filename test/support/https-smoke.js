import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import https from 'node:https'
import { chromium, webkit } from '@playwright/test'
import WebSocket from 'ws'

const [, , port, caPath, expectedRevision] = process.argv
const origin = `https://localhost:${port}`
const ca = readFileSync(caPath)

function request(path, headers) {
  return new Promise((resolve, reject) => {
    const req = https.get(origin + path, { ca, headers, family: 4, timeout: 5000 }, response => {
      response.setEncoding('utf8')
      let body = ''
      response.on('data', chunk => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body }))
      response.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('HTTPS request timed out')))
    req.on('error', reject)
  })
}

const health = await request('/health')
assert.equal(health.status, 200)
assert.deepEqual(JSON.parse(health.body), { status: 'ok', revision: expectedRevision })
assert.equal((await request('/history', { host: 'localhost' })).status, 401)
const app = await request('/')
assert.equal(app.status, 200)
assert.match(app.body, /Try a sample town hall/)
const config = await request('/config')
assert.deepEqual(JSON.parse(config.body), { live: false, accounts: true, signedIn: false })

function openSocket(mode, verify) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`wss://localhost:${port}/session?mode=${mode}`, {
      headers: { Origin: origin }, ca, family: 4, handshakeTimeout: 5000
    })
    const events = []
    const timer = setTimeout(() => {
      socket.terminate()
      reject(new Error('Sample did not complete when tested through the proxy'))
    }, 15000)
    socket.on('message', data => events.push(JSON.parse(data.toString())))
    socket.on('unexpected-response', (request, response) => {
      request.destroy()
      clearTimeout(timer)
      try {
        resolve(verify(events, response.statusCode))
      } catch (error) {
        reject(error)
      }
    })
    socket.on('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    socket.on('close', () => {
      clearTimeout(timer)
      try {
        resolve(verify(events, 101))
      } catch (error) {
        reject(error)
      }
    })
  })
}

await openSocket('live', (_, status) => assert.equal(status, 403))
await openSocket('sample', (events, status) => {
  assert.equal(status, 101)
  assert.equal(events[0].type, 'ready')
  assert.equal(events.at(-1).type, 'done')
  assert.equal(events.filter(event => event.type === 'claim').length, 4)
  assert.equal(events.filter(event => event.type === 'result').length, 4)
})
console.log('Verified release revision, HTTPS, restricted live access and WebSocket replay through Caddy.')

await Promise.all([chromium, webkit].map(async engine => {
  const browser = await engine.launch()
  try {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      // The Node probes above verify the test CA. The browsers use an isolated temporary context.
      ignoreHTTPSErrors: true,
    })
    await page.goto(origin)
    await page.getByRole('link', { name: 'Continue with Google' }).waitFor()
    await page.getByRole('button', { name: 'Continue with email' }).waitFor()
    await page.getByRole('button', { name: 'Try a sample town hall' }).click()
    await page.locator('.card').first().getByText('Checking…').waitFor({ timeout: 6000 })
    console.log(`${engine.name()} opened the sample WebSocket from the app.`)
  } finally {
    await browser.close()
  }
}))
