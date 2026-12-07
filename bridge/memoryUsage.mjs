/**
 * Which confirmed experience was used where, and how it went (stage 3, owner TZ 06.12.2026): the evidence that the
 * memory is applied, and the history behind a skill's successes and failures.
 *
 *   offered    put into a task's context (jarvis-team pack) or a dialog turn's prompt (recall result.used)
 *   succeeded  the task it was offered to was accepted after an independent check
 *   failed     the task it was offered to was rejected
 *
 * One table, memory_usage, added beside schema 3 (CREATE IF NOT EXISTS — additive: code of stage 2 ignores it, so
 * a rollback of the code keeps working on this file). Rows hold ids, codes and a task reference, never content.
 * A skill's own counters (uses / successes / failures) follow the outcomes, once per task.
 */
const TARGETS = ['knowledge', 'lesson', 'skill']
const EVENTS = ['offered', 'succeeded', 'failed']
const TABLE = { knowledge: 'knowledge', lesson: 'lessons', skill: 'skills' }

export const USAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_usage (
  id        INTEGER PRIMARY KEY,
  at        TEXT NOT NULL,
  task_ref  TEXT NOT NULL,
  principal TEXT NOT NULL,
  target    TEXT NOT NULL CHECK (target IN ('knowledge','lesson','skill')),
  target_id INTEGER NOT NULL,
  event     TEXT NOT NULL CHECK (event IN ('offered','succeeded','failed')),
  detail    TEXT NOT NULL DEFAULT '',
  UNIQUE (task_ref, target, target_id, event)
);
CREATE INDEX IF NOT EXISTS memory_usage_target ON memory_usage (target, target_id);
CREATE INDEX IF NOT EXISTS memory_usage_at ON memory_usage (at);
`

/** `db` is the knowledge.db handle (kb[DB]). */
export function createUsageLog(db, { now = () => new Date() } = {}) {
  db.exec(USAGE_SCHEMA)
  const insert = db.prepare(
    'INSERT OR IGNORE INTO memory_usage (at, task_ref, principal, target, target_id, event, detail) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const exists = (target, id) => Boolean(db.prepare(`SELECT 1 FROM ${TABLE[target]} WHERE id = ?`).get(id))

  /** One event; a repeat of the same (task, record, event) is not counted twice. Returns true when recorded. */
  function record({ taskRef, principal, target, id, event, detail = '' }) {
    if (!TARGETS.includes(target) || !EVENTS.includes(event)) throw new Error(`bad usage ${target}/${event}`)
    if (typeof taskRef !== 'string' || !taskRef || taskRef.length > 120) throw new Error('bad task ref')
    if (!Number.isSafeInteger(id) || !exists(target, id)) return false
    const added = insert.run(now().toISOString(), taskRef, principal, target, id, event, String(detail).slice(0, 200)).changes > 0
    if (added && target === 'skill') {
      const col = { offered: 'uses', succeeded: 'successes', failed: 'failures' }[event]
      db.prepare(`UPDATE skills SET ${col} = ${col} + 1 WHERE id = ?`).run(id)
    }
    return added
  }

  /** Every line of one task (target, id, event, detail). */
  function eventsOfTask(taskRef) {
    return db.prepare('SELECT target, target_id AS id, event, detail, principal FROM memory_usage WHERE task_ref = ? ORDER BY id').all(taskRef)
  }

  /**
   * The helper says it used an offered record: noted on the `offered` line itself (detail 'applied-claimed'). It is the
   * helper's word, not a checked result — succeeded/failed come only from Claude's check (owner TZ 07.12.2026, §3).
   */
  function markClaimed(taskRef, target, id) {
    return db.prepare("UPDATE memory_usage SET detail = 'applied-claimed' WHERE task_ref = ? AND target = ? AND target_id = ? AND event = 'offered'").run(taskRef, target, id).changes > 0
  }

  /** Which events one task already has for one record. */
  function eventsFor(taskRef, target, id) {
    return db.prepare('SELECT event FROM memory_usage WHERE task_ref = ? AND target = ? AND target_id = ?').all(taskRef, target, id).map((r) => r.event)
  }

  /** The outcome of a task for everything that was offered to it. */
  function outcome(taskRef, ok, { principal, detail = '' } = {}) {
    const offered = db.prepare("SELECT target, target_id FROM memory_usage WHERE task_ref = ? AND event = 'offered'").all(taskRef)
    let n = 0
    for (const o of offered) n += record({ taskRef, principal, target: o.target, id: o.target_id, event: ok ? 'succeeded' : 'failed', detail }) ? 1 : 0
    return n
  }

  /** Recent use, newest first: what was applied, to which task, how it ended. */
  function recent({ target = null, limit = 10 } = {}) {
    const rows = db.prepare(`
      SELECT u.task_ref, u.target, u.target_id, MIN(u.at) AS at, MIN(u.principal) AS principal,
             MAX(u.event = 'offered') AS offered, MAX(u.event = 'succeeded') AS succeeded, MAX(u.event = 'failed') AS failed
        FROM memory_usage u ${target ? 'WHERE u.target = ?' : ''}
       GROUP BY u.task_ref, u.target, u.target_id ORDER BY at DESC LIMIT ?`).all(...(target ? [target] : []), Math.min(limit, 50))
    return rows.map((r) => ({ taskRef: r.task_ref, target: r.target, id: r.target_id, at: r.at, principal: r.principal,
      offered: Boolean(r.offered), outcome: r.succeeded ? 'succeeded' : r.failed ? 'failed' : 'open' }))
  }

  /** Counts for the monitoring line. */
  function stats() {
    const by = Object.fromEntries(EVENTS.map((e) => [e, 0]))
    for (const r of db.prepare('SELECT event, COUNT(*) AS n FROM memory_usage GROUP BY event').all()) by[r.event] = r.n
    return by
  }

  return { record, outcome, eventsFor, eventsOfTask, markClaimed, recent, stats }
}

/**
 * Counts for the monitoring line (bridge /health → vz-prod-health): candidates, confirmations, conflicts, use,
 * refusals in the last day. Numbers only. Cached for a minute — /health is polled.
 */
export function memoryMetrics(db, { now = () => new Date(), ttlMs = 60_000 } = {}) {
  let cache = null
  return () => {
    const t = now().getTime()
    if (cache && t - cache.at < ttlMs) return cache.value
    const one = (sql, ...a) => db.prepare(sql).get(...a)?.n ?? 0
    const has = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
    const dayAgo = new Date(t - 86_400_000).toISOString()
    const value = {
      knowledge: { confirmed: one("SELECT COUNT(*) n FROM knowledge WHERE status = 'active' AND confidence = 'verified'"),
        candidates: one("SELECT COUNT(*) n FROM knowledge WHERE status = 'active' AND confidence = 'unverified'"),
        conflicts: one("SELECT COUNT(*) n FROM knowledge c JOIN knowledge v ON v.id = c.related_id WHERE c.status = 'active' AND c.confidence = 'unverified' AND v.status = 'active' AND v.confidence = 'verified' AND v.answer <> c.answer") },
      lessons: { confirmed: one("SELECT COUNT(*) n FROM lessons WHERE retired = 0 AND fix_status = 'verified'"),
        candidates: one("SELECT COUNT(*) n FROM lessons WHERE retired = 0 AND fix_status <> 'verified'") },
      skills: { confirmed: one("SELECT COUNT(*) n FROM skills WHERE status = 'verified'"),
        candidates: one("SELECT COUNT(*) n FROM skills WHERE status = 'hypothesis'") },
      usage: has('memory_usage') ? Object.fromEntries(db.prepare('SELECT event, COUNT(*) n FROM memory_usage GROUP BY event').all().map((r) => [r.event, r.n])) : {},
      day: has('memory_audit') ? Object.fromEntries(db.prepare('SELECT action, COUNT(*) n FROM memory_audit WHERE at >= ? GROUP BY action').all(dayAgo).map((r) => [r.action, r.n])) : {},
    }
    cache = { at: t, value }
    return value
  }
}
