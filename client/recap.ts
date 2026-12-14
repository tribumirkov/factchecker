import type { ClaimText, Status } from './events.js'

type Finding = ClaimText & { status: Status; explanation: string }

function findingText(check: Finding, limit: number) {
  const explanation = check.explanation.trim().replace(/\s+/gu, ' ')
  // Keep the entire finding, including its qualifications. For a long or missing
  // finding, identify the checked claim with its verdict instead of asserting it.
  if (explanation && explanation.length <= limit &&
      explanation !== 'The check did not find enough citable evidence for a verdict.') return explanation
  const claim = (check.followUp || check.interpretation || check.excerpt).trim().replace(/\s+/gu, ' ')
  const label = check.status[0].toUpperCase() + check.status.slice(1)
  if (!claim) return explanation || label
  const characters = Array.from(claim)
  const size = limit - label.length - 4
  const subject = characters.length > size ? characters.slice(0, size).join('').trimEnd() + '…' : claim
  return label + ' — ' + subject
}

// Both storage paths and the first paint in History use the same spoken-order findings.
export function recapFromChecks(checks: Finding[]) {
  const outcomes = new Set<Status>()
  const selected = []
  for (const check of checks) {
    if (outcomes.has(check.status)) continue
    outcomes.add(check.status)
    selected.push(check)
  }
  if (selected.length === 1 && checks.length > 1) selected.push(checks[checks.length - 1])
  const limit = Math.floor(300 / selected.length)
  return [...new Set(selected.map(check => findingText(check, limit)))].join(' ')
}
