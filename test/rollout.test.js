import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const rollout = fileURLToPath(new URL('../deploy/rollout', import.meta.url))

test('records a verified release, restores on failure and can roll back', t => {
  const root = mkdtempSync(join(tmpdir(), 'factchecker-rollout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(root, 'runtime.env'), 'FACTCHECKER_DOMAIN=local.invalid\n')
  const old = 'a'.repeat(40)
  const candidate = 'b'.repeat(40)
  const broken = 'c'.repeat(40)
  const image = revision => 'ghcr.io/tribumirkov/factchecker@sha256:' + revision.padEnd(64, '0')
  for (const revision of [old, candidate, broken]) {
    const dir = join(root, 'releases', revision)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'Caddyfile'), '')
    writeFileSync(join(dir, 'compose.yaml'), '')
  }

  const stub = (name, body) => writeFileSync(join(bin, name), '#!/bin/bash\nset -eu\n' + body, { mode: 0o700 })
  stub('flock', 'exit 0\n')
  stub('docker', `
case " $* " in
  *" up "*) printf '%s\\n' "$FACTCHECKER_IMAGE" | cut -d: -f2 | cut -c1-40 >"$TEST_ROOT/running" ;;
  *" exec "*) printf '%s\\n' 'local.invalid' ;;
  *) exit 1 ;;
esac
`)
  stub('curl', `
revision=$(cat "$TEST_ROOT/running")
if [[ $revision == "$BROKEN_REVISION" ]]; then exit 22; fi
printf '{"status":"ok","revision":"%s"}\\n' "$revision"
`)

  const run = (...args) => spawnSync('bash', [rollout, root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_ROOT: root, BROKEN_REVISION: broken }
  })
  const active = () => readFileSync(join(root, 'active'), 'utf8').split('\n').slice(0, 2)
  const deploy = revision => run('deploy', revision, image(revision), image(revision).replace('factchecker@', 'factchecker-proxy@'))
  const first = deploy(old)
  assert.equal(first.status, 0, first.stderr)
  assert.deepEqual(active(), [old, ''])
  const second = deploy(candidate)
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual(active(), [candidate, old])
  const failed = deploy(broken)
  assert.equal(failed.status, 1, failed.stderr)
  assert.deepEqual(active(), [candidate, old])
  assert.equal(readFileSync(join(root, 'running'), 'utf8').trim(), candidate)
  const rollback = run('rollback')
  assert.equal(rollback.status, 0, rollback.stderr)
  assert.deepEqual(active(), [old, candidate])
  assert.equal(readFileSync(join(root, 'running'), 'utf8').trim(), old)
})
