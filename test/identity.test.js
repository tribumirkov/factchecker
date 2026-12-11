import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { configuredAccounts } from '../server/accounts.js'
import { googleIdentity } from '../server/google.js'
import { hash, token } from '../server/store.js'

const origin = 'https://example.test'

test('the production email adapter delivers a one-time code and sets secure browser cookies', async t => {
  const accounts = configuredAccounts({
    NODE_ENV: 'production', FACTCHECKER_ORIGIN: origin, FACTCHECKER_DB: ':memory:',
    GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test', OPENAI_API_KEY: 'test',
    RESEND_API_KEY: 'synthetic', EMAIL_FROM: 'sender@example.test'
  })
  t.after(() => accounts.close())
  let mail
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.resend.com/emails')
    assert.equal(options.headers.Authorization, 'Bearer synthetic')
    mail = JSON.parse(options.body)
    return Response.json({ id: 'test' })
  })
  async function submit(path, body, cookie) {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      headers: { origin, host: 'example.test', cookie, 'content-type': 'application/json', 'x-real-ip': '127.0.0.1' },
      method: 'POST'
    })
    const response = new ServerResponse(request)
    await accounts.handle(request, response, path)
    assert.equal(response.statusCode, 200)
    const header = [response.getHeader('Set-Cookie')].flat()[0]
    assert.match(header, /^__Host-fc-.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/)
    return header.split(';')[0]
  }
  const email = 'reader@example.test'
  const challenge = await submit('/auth/email', { email })
  assert.equal(mail.from, 'sender@example.test')
  assert.deepEqual(mail.to, [email])
  const code = mail.text.match(/\b\d{6}\b/)[0]
  const cookie = await submit('/auth/verify', { code }, challenge)
  assert.ok(accounts.account({ headers: { cookie } }))
})

test('Google uses discovery, PKCE, signed identity claims and a matching nonce', async t => {
  const issuer = 'https://accounts.google.com'
  const client = 'synthetic-client'
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url')
  const verifier = token()
  const nonce = token()
  const state = token()
  const now = Math.floor(Date.now() / 1000)
  const claims = {
    iss: issuer, sub: '123', aud: client, iat: now, exp: now + 60,
    nonce, email: 'reader@gmail.com', email_verified: true
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    switch (url) {
      case issuer + '/.well-known/openid-configuration':
        return Response.json({
          issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
          jwks_uri: issuer + '/keys', id_token_signing_alg_values_supported: ['RS256']
        })
      case issuer + '/keys':
        return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256' }] })
      case issuer + '/token': {
        assert.equal(new URLSearchParams(options.body).get('code_verifier'), verifier)
        const data = encode({ alg: 'RS256', kid: 'test' }) + '.' + encode(claims)
        const signature = sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')
        return Response.json({ token_type: 'Bearer', access_token: 'test', id_token: data + '.' + signature })
      }
      default: assert.fail('Unexpected identity endpoint')
    }
  })
  const google = googleIdentity(client, 'synthetic')
  const callback = new URL('/auth/google/callback', origin)
  const url = new URL(await google.authorizationURL({ callback, challenge: hash(verifier), state, nonce }))
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('code_challenge'), hash(verifier))
  assert.equal(url.searchParams.get('redirect_uri'), callback.href)
  callback.search = new URLSearchParams({ state, code: 'example' }).toString()
  const verify = () => google.verify(callback, { verifier, state, nonce })
  assert.deepEqual(await verify(), { subject: 'google:123', gmail: claims.email })
  claims.email_verified = false
  assert.equal((await verify()).gmail, undefined)
  claims.nonce = token()
  await assert.rejects(verify)
})
