import { body, json } from './accounts.js'

export function isLoopback(host) {
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
}

export function createSummaryHandler(provider, accounts) {
  const pending = new Map()
  return async (request, response) => {
    const fail = status => json(response, status, { ok: false })
    const { host, origin } = request.headers
    if (request.method !== 'POST') return fail(405)
    if (origin !== `https://${host}` && origin !== `http://${host}`) return fail(403)
    if (accounts ? origin !== accounts.origin : !isLoopback(host)) return fail(403)
    // Local history can contain 300 checks with multi-byte text. Hosted clients send IDs only.
    const input = await body(request, accounts ? 1024 : 2 * 1024 * 1024)
    const member = accounts?.account(request)
    if (accounts && !member) return fail(401)
    if (!provider?.summarize) return fail(503)

    // On hosted sites accept only a reference to the listener's saved session.
    let checks = input.checks
    let latest
    if (member) {
      if (typeof input.listening !== 'string') return fail(400)
      checks = accounts.store.sessionChecks(member.owner, input.listening)
      if (!checks.length) return fail(404)
      latest = checks.reduce((a, b) => a.id > b.id ? a : b)
      if (latest.id !== input.id) return fail(409)
      if (latest.summary) return json(response, 200, { summary: latest.summary })
    }
    if (!Array.isArray(checks) || !checks.length || checks.length > 300 ||
        checks.some(item => !['supported', 'contradicted', 'unclear'].includes(item?.status) ||
          typeof item.excerpt !== 'string' || typeof item.explanation !== 'string')) return fail(400)

    const key = latest?.id ?? Symbol()
    if (!pending.has(key)) {
      if (pending.size >= 8) return fail(429)
      if (member && !accounts.store.take(member.owner, 'summary', 1, Date.now())) return fail(429)
      // Keep input bounded and cover the whole talk, including the final checks.
      const count = Math.min(checks.length, 40)
      const findings = Array.from({ length: count }, (_, i) => {
        const check = checks[Math.round(i * (checks.length - 1) / Math.max(1, count - 1))]
        const assertion = member ? check.followUp ?? check.interpretation ?? check.excerpt : check.excerpt
        return { status: check.status, excerpt: assertion.slice(0, 700), explanation: check.explanation.slice(0, 500) }
      })
      const job = provider.summarize(findings, AbortSignal.timeout(12000)).then(summary => {
        // Attach to this version of the session. A later check invalidates the cache automatically.
        if (member && !accounts.store.saveSummary(member.owner, latest.id, summary)) return null
        return summary
      }).finally(() => pending.delete(key))
      pending.set(key, job)
    }
    const summary = await pending.get(key)
    if (member && accounts.account(request)?.owner !== member.owner) return fail(401)
    if (!summary) return fail(404)
    json(response, 200, { summary })
  }
}
