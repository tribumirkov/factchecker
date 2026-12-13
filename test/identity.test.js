import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { ServerResponse } from 'node:http'
import { test } from 'node:test'
import { createAccounts } from '../server/accounts.js'
import { googleIdentity } from '../server/google.js'
import { hash, openStore, token } from '../server/store.js'

const origin = 'https://example.test'

test('Google sign-in on HTTPS sets secure browser and session cookies', async t => {
  const accounts = createAccounts({
    origin, store: openStore(':memory:'),
    google: {
      async authorizationURL({ callback, state }) { return callback.href + '?state=' + state + '&code=test' },
      async verify() { return { subject: 'google:synthetic' } }
    }
  })
  t.after(() => accounts.close())
  async function visit(url, cookie) {
    const request = { url, headers: { host: 'example.test', cookie }, method: 'GET' }
    const response = new ServerResponse(request)
    await accounts.handle(request, response, new URL(url, origin).pathname)
    assert.equal(response.statusCode, 303)
    const header = [response.getHeader('Set-Cookie')].flat()[0]
    assert.match(header, /^__Host-fc-.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/)
    return { cookie: header.split(';')[0], location: response.getHeader('location') }
  }
  const challenge = await visit('/auth/google')
  assert.match(challenge.cookie, /^__Host-fc-challenge=/)
  const session = await visit(challenge.location, challenge.cookie)
  assert.equal(session.location, '/')
  assert.ok(accounts.account({ headers: { cookie: session.cookie } }))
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
