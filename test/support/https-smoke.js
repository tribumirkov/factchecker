import assert from 'node:assert/strict'
import { once } from 'node:events'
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
assert.equal((await request('/history')).status, 401)
const app = await request('/')
assert.equal(app.status, 200)
assert.match(app.body, /Fact-check history/)
assert.match(app.body, /Limited beta/)
for (const [path, title] of [['/privacy', 'Privacy Policy'], ['/terms', 'Terms of Service']]) {
  assert.ok(app.body.includes('href="' + path + '"'))
  const page = await request(path)
  assert.equal(page.status, 200)
  assert.ok(page.body.includes('<h1>' + title + '</h1>'))
}
const config = await request('/config')
assert.deepEqual(JSON.parse(config.body), { live: false, accounts: true, signedIn: false })

for (const mode of ['live', 'sample']) {
  const socket = new WebSocket(`wss://localhost:${port}/session?mode=${mode}`, {
    headers: { Origin: origin }, ca, family: 4, handshakeTimeout: 5000
  })
  await assert.rejects(once(socket, 'open'), /403/)
}
console.log('Verified release revision, HTTPS and restricted WebSocket access through Caddy.')

const session = readFileSync(0, 'utf8').trim()
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch()
  try {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      // The Node probes above verify the test CA. The browsers use an isolated temporary context.
      ignoreHTTPSErrors: true,
    })
    await page.goto(origin)
    await page.getByRole('link', { name: 'Continue with Google' }).waitFor()
    assert.equal(await page.locator('#email-start, #email-dialog, input[autocomplete="one-time-code"]').count(), 0)
    await page.context().addCookies([{
      name: '__Host-fc-session', value: session, url: origin, secure: true, httpOnly: true, sameSite: 'Lax'
    }])
    await page.reload()
    await page.evaluate(() => {
      // Silence exercises the live socket without sending audio to a provider.
      globalThis.MediaDevices.prototype.getUserMedia = async () =>
        new globalThis.AudioContext().createMediaStreamDestination().stream
    })
    await page.getByRole('button', { name: 'Start listening' }).click()
    await page.getByRole('button', { name: 'Stop listening' }).click({ timeout: 8000 })
    await page.getByRole('button', { name: 'Fact-check history' }).click()
    await page.getByText('Your completed live checks will appear here.').waitFor()
    console.log(`${engine.name()} opened an authenticated live WebSocket and private history.`)
  } finally {
    await browser.close()
  }
}
