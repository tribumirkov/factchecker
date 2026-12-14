import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export const token = () => randomBytes(32).toString('base64url')
export const hash = value => createHash('sha256').update(value).digest('base64url')
export const sessionSeconds = 30 * 24 * 3600
// The ISO prefix orders listening sessions by start time. The suffix separates simultaneous starts.
export const listeningId = started => new Date(started).toISOString() + '/' + randomUUID()

export function openStore(filename, { minutes = 30, checks = 40, siteMinutes = 600, siteChecks = 800 } = {}) {
  const limits = {
    audio: [minutes * 60000, siteMinutes * 60000],
    research: [checks, siteChecks],
    summary: [checks, siteChecks]
  }
  if (Object.values(limits).flat().some(n => !Number.isSafeInteger(n) || n < 1)) {
    throw new Error('Invalid daily limits')
  }
  const db = new DatabaseSync(filename)
  db.exec(`PRAGMA busy_timeout=3000;
    PRAGMA journal_mode=WAL;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS identities (subject TEXT PRIMARY KEY, owner TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS expiry ON sessions(expires);
    CREATE TABLE IF NOT EXISTS history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, heard INTEGER NOT NULL,
      excerpt TEXT NOT NULL, status TEXT NOT NULL, explanation TEXT NOT NULL, sources TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS by_owner ON history(owner, id DESC);
    CREATE TABLE IF NOT EXISTS usage (
      owner TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, amount INTEGER NOT NULL,
      PRIMARY KEY (owner, day, kind)
    );`)

  const columns = db.prepare('PRAGMA table_info(history)').all().map(column => column.name)
  for (const [name, type] of [
    ['listening', 'TEXT'], ['position', 'INTEGER'], ['summary', 'TEXT'], ['retrySummary', 'INTEGER'],
    ['followUp', 'TEXT'], ['interpretation', 'TEXT'], ['sessionName', 'TEXT']
  ]) {
    if (!columns.includes(name)) db.exec(`ALTER TABLE history ADD COLUMN ${name} ${type}`)
  }
  // Rows written before session tracking (including after a rollback) have no reliable grouping.
  db.exec(`UPDATE history SET listening = strftime('%Y-%m-%dT%H:%M:%fZ', heard / 1000.0, 'unixepoch') || '/' || id
      WHERE listening IS NULL;
    CREATE INDEX IF NOT EXISTS by_listening ON history(owner, listening DESC);`)

  const debit = db.prepare(`INSERT INTO usage (owner, day, kind, amount) VALUES (?, ?, ?, ?)
    ON CONFLICT(owner, day, kind) DO UPDATE SET amount = usage.amount + excluded.amount
    WHERE usage.amount + excluded.amount <= ?`)
  const select = db.prepare('SELECT owner FROM identities WHERE subject=?')
  const insert = db.prepare('INSERT OR IGNORE INTO identities VALUES (?, ?)')
  const current = db.prepare('SELECT owner, expires FROM sessions WHERE digest=? AND expires>?')
  const save = db.prepare(`INSERT INTO history(owner, heard, excerpt, status, explanation, sources, listening, position, followUp, interpretation)
    VALUES(?,?,?,?,?,?,?,?,?,?)`)
  const recent = db.prepare(`SELECT DISTINCT listening FROM history
    WHERE owner=? AND listening<? ORDER BY listening DESC LIMIT 26`)
  const sessionChecks = db.prepare(`SELECT id, heard, excerpt, status, explanation, sources, listening, position,
      summary, retrySummary, followUp, interpretation, sessionName
    FROM history WHERE owner=? AND listening=? ORDER BY heard, position`)

  return {
    login({ subject, gmail }, now) {
      // Only a Google-verified Gmail address may join an existing email account.
      const id = hash(subject)
      const mailbox = gmail && hash('email:' + gmail)
      const owner = select.get(id)?.owner ?? (mailbox && select.get(mailbox)?.owner) ?? token()
      insert.run(id, owner)
      if (mailbox) insert.run(mailbox, owner)
      const secret = token()
      db.prepare('DELETE FROM sessions WHERE expires<=?').run(now)
      db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(hash(secret), owner, now + sessionSeconds * 1000)
      return secret
    },
    session(secret, now) {
      if (!secret) return
      const digest = hash(secret)
      const row = current.get(digest, now)
      if (row) return { ...row, digest }
    },
    revoke(digest) {
      db.prepare('DELETE FROM sessions WHERE digest=?').run(digest)
    },
    save(owner, heard, excerpt, { status, explanation, sources, followUp = null, interpretation = null }, listening = listeningId(heard), position = 0) {
      if (status === 'unavailable') return
      save.run(owner, heard, excerpt, status, explanation, JSON.stringify(sources), listening, position, followUp, interpretation)
    },
    history(owner, before = 'Z') {
      const rows = recent.all(owner, before)
      const items = rows.slice(0, 25).flatMap(({ listening }) => sessionChecks.all(owner, listening))
        .map(row => ({ ...row, sources: JSON.parse(row.sources) }))
      return { items, next: rows.length > 25 ? rows[24].listening : null }
    },
    sessionChecks(owner, listening) {
      return sessionChecks.all(owner, listening)
    },
    renameSession(owner, listening, name) {
      // The first saved row stays fixed even if more results arrive out of speech order.
      return db.prepare(`UPDATE history SET sessionName=? WHERE id=(
        SELECT min(id) FROM history WHERE owner=? AND listening=?
      )`).run(name || null, owner, listening).changes === 1
    },
    saveSummary(owner, id, summary, retry = false) {
      return db.prepare('UPDATE history SET summary=?, retrySummary=? WHERE owner=? AND id=?')
        .run(summary, Number(retry), owner, id).changes === 1
    },
    clear(owner) {
      db.prepare('DELETE FROM history WHERE owner=?').run(owner)
    },
    take(owner, kind, amount, now) {
      const [personal, site] = limits[kind]
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > Math.min(personal, site)) return false
      const day = new Date(now).toISOString().slice(0, 10)
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('DELETE FROM usage WHERE day < ?').run(day)
        const ok = debit.run(owner, day, kind, amount, personal).changes === 1 &&
          debit.run('*', day, kind, amount, site).changes === 1
        db.exec(ok ? 'COMMIT' : 'ROLLBACK')
        return ok
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    close() { db.close() }
  }
}
