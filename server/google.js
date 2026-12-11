import {
  authorizationCodeGrant, buildAuthorizationUrl, discovery, enableNonRepudiationChecks
} from 'openid-client'

export function googleIdentity(clientId, clientSecret) {
  let pending
  async function configuration() {
    pending ??= discovery(new URL('https://accounts.google.com'), clientId, clientSecret, undefined, {
      execute: [enableNonRepudiationChecks]
    }).catch(error => {
      pending = undefined
      throw error
    })
    return pending
  }

  return {
    async authorizationURL({ callback, challenge, state, nonce }) {
      return buildAuthorizationUrl(await configuration(), {
        redirect_uri: callback.href,
        scope: 'openid email',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        nonce
      }).href
    },

    async verify(callback, { verifier, state, nonce }) {
      const tokens = await authorizationCodeGrant(await configuration(), callback, {
        pkceCodeVerifier: verifier,
        expectedState: state,
        expectedNonce: nonce
      })
      const claims = tokens.claims()
      const subject = claims?.sub
      if (typeof subject !== 'string' || subject.length === 0) throw new Error('Google identity missing')
      const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : ''
      return {
        subject: 'google:' + subject,
        gmail: claims.email_verified === true && email.endsWith('@gmail.com') ? email : undefined
      }
    }
  }
}
