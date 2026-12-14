import { recapFromChecks } from '../dist/recap.js'
import { body, json } from './accounts.js'

export function isLoopback(host) {
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
}

export function createSummaries(provider, accounts) {
  const pending = new Map()
  let active = 0

  async function saved(owner, listening, expectedId) {
    const checks = accounts.store.sessionChecks(owner, listening)
    if (!checks.length) return { status: 404 }
    const latest = checks.reduce((a, b) => a.id > b.id ? a : b)
    if (expectedId !== undefined && latest.id !== expectedId) return { status: 409 }
    if (latest.summary?.trim() && !latest.retrySummary) return { summary: latest.summary }
    if (!pending.has(latest.id)) {
      const background = expectedId === undefined
      const job = generate(checks, owner).then(({ summary }) => {
        // A failed background attempt can be improved once when the row becomes visible.
        // Saving against this version never recreates deleted checks or masks later results.
        const text = summary || latest.summary?.trim() || recapFromChecks(checks)
        const saved = accounts.store.saveSummary(owner, latest.id, text, background && !summary)
        return saved ? { summary: text } : { status: 404 }
      }).finally(() => pending.delete(latest.id))
      pending.set(latest.id, job)
    }
    return pending.get(latest.id)
  }

  async function generate(checks, owner) {
    if (!Array.isArray(checks) || !checks.length || checks.length > 300 ||
        checks.some(item => !['supported', 'contradicted', 'unclear'].includes(item?.status) ||
          typeof item.excerpt !== 'string' || typeof item.explanation !== 'string')) return { status: 400 }
    if (!provider?.summarize) return { status: 503 }
    if (active >= 8) return { status: 429 }
    active++
    try {
      if (owner && !accounts.store.take(owner, 'summary', 1, Date.now())) return { status: 429 }
      // Keep input bounded and cover the whole talk, including the final checks.
      const count = Math.min(checks.length, 40)
      const findings = Array.from({ length: count }, (_, i) => {
        const check = checks[Math.round(i * (checks.length - 1) / Math.max(1, count - 1))]
        const assertion = owner ? check.followUp ?? check.interpretation ?? check.excerpt : check.excerpt
        return { status: check.status, excerpt: assertion.slice(0, 700), explanation: check.explanation.slice(0, 500) }
      })
      const summary = await provider.summarize(findings, AbortSignal.timeout(12000))
      return typeof summary === 'string' && summary.trim() ? { summary: summary.trim() } : { status: 503 }
    } catch {
      return { status: 503 }
    } finally {
      active--
    }
  }

  async function handle(request, response) {
    const fail = status => json(response, status, { ok: false })
    const { host, origin } = request.headers
    if (request.method !== 'POST') return fail(405)
    if (origin !== `https://${host}` && origin !== `http://${host}`) return fail(403)
    if (accounts ? origin !== accounts.origin : !isLoopback(host)) return fail(403)
    // Local history can contain 300 checks with multi-byte text. Hosted clients send IDs only.
    const input = await body(request, accounts ? 1024 : 2 * 1024 * 1024)
    const member = accounts?.account(request)
    if (accounts && !member) return fail(401)
    if (member && typeof input.listening !== 'string') return fail(400)
    const { summary, status } = member
      ? await saved(member.owner, input.listening, input.id ?? null)
      : await generate(input.checks)
    if (member && accounts.account(request)?.owner !== member.owner) return fail(401)
    if (status) return fail(status)
    json(response, 200, { summary })
  }

  return { saved, handle }
}
