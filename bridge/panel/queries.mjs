/**
 * Stage 7: read-only queries for the knowledge control panel. A READ-ONLY connection, bounded results, and every text that
 * leaves goes through the same privacy inspection as the vault (a record with secrets/personal data shows only its id and
 * "withheld"). Nothing here writes; changing knowledge stays with the candidate/confirmation flow.
 */
import { DatabaseSync } from 'node:sqlite'
import { inspect } from '../contentGuard.mjs'

const PROJECTS = ['jarvis', 'yug-transfer', 'shared', 'tech', 'helpers']
const LIMIT = 100
const KNOWLEDGE_FIELDS = 'id, project, kind, topic, question, answer, status, confidence, provenance, source, retired_reason, updated_at, review_after, expires_at, related_id'
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
const lim = (v, d = 50) => Math.max(1, Math.min(LIMIT, Number.parseInt(v, 10) || d))
const proj = (p) => (PROJECTS.includes(p) ? p : null)

const safe = (value) => typeof value !== 'string' || !value || inspect(value).ok

/** Reduce unsafe rows to their safe identifiers before any text is clipped. */
function guarded(row, clips = {}) {
  if (!Object.values(row).every(safe)) return {
    id: safe(row.id) ? row.id : null, project: safe(row.project) ? row.project : null, withheld: true,
  }
  return clipped(row, clips)
}

function clipped(row, clips) {
  for (const [field, length] of Object.entries(clips)) row[field] = clip(row[field], length)
  return row
}

function knowledgeRow(row, clips, hidden) {
  const checked = guarded(row, clips)
  delete checked.source
  for (const field of hidden) delete checked[field]
  return checked
}

const grouped = (rows) => Object.fromEntries(rows.filter((r) => safe(r.k)).map((r) => [r.k, r.n]))

export function createPanelQueries({ dbFile, now = () => new Date() }) {
  const open = () => new DatabaseSync(dbFile, { readOnly: true })
  const run = (fn) => { const db = open(); try { return fn(db) } finally { db.close() } }
  const where = (clauses, args, key, value) => { if (value !== null && value !== undefined) { clauses.push(`${key} = ?`); args.push(value) } }

  const overview = () => run((db) => {
    const one = (sql, ...a) => db.prepare(sql).get(...a)
    const group = (sql) => grouped(db.prepare(sql).all())
    const today = now().toISOString()
    return {
      knowledge: { total: one('SELECT count(*) n FROM knowledge').n, byStatus: group('SELECT status k, count(*) n FROM knowledge GROUP BY 1'), byProject: group('SELECT project k, count(*) n FROM knowledge GROUP BY 1'), byConfidence: group('SELECT confidence k, count(*) n FROM knowledge GROUP BY 1'), byKind: group('SELECT kind k, count(*) n FROM knowledge GROUP BY 1') },
      lessons: { total: one('SELECT count(*) n FROM lessons').n, retired: one('SELECT count(*) n FROM lessons WHERE retired = 1').n },
      skills: { total: one('SELECT count(*) n FROM skills').n, byStatus: group('SELECT status k, count(*) n FROM skills GROUP BY 1') },
      episodes: one('SELECT count(*) n FROM episodes').n,
      stale: one("SELECT count(*) n FROM knowledge WHERE status = 'active' AND ((review_after IS NOT NULL AND review_after < ?) OR (expires_at IS NOT NULL AND expires_at < ?))", today, today).n,
      contradictions: contradictionsCount(db),
      candidates: one("SELECT count(*) n FROM knowledge WHERE status = 'active' AND confidence = 'unverified'").n,
      audit: one('SELECT count(*) n FROM memory_audit').n,
    }
  })

  function contradictionsCount(db) {
    return db.prepare("SELECT count(*) n FROM (SELECT project, qkey FROM knowledge WHERE status = 'active' AND qkey <> '' GROUP BY project, qkey HAVING count(DISTINCT answer) > 1)").get().n
  }

  const search = ({ q = '', project = null, status = 'active', limit } = {}) => run((db) => {
    const clauses = [], args = []
    where(clauses, args, 'project', proj(project)); where(clauses, args, 'status', ['active', 'retired', 'superseded'].includes(status) ? status : 'active')
    const query = String(q).trim().toLocaleLowerCase('ru')
    const terms = query.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 1).slice(0, 6)
    const rows = db.prepare(`SELECT ${KNOWLEDGE_FIELDS} FROM knowledge WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ${query ? 2000 : lim(limit)}`).all(...args)
    const matches = []
    const max = lim(limit)
    for (const candidate of rows) {
      const row = knowledgeRow(candidate, {}, ['retired_reason', 'review_after', 'expires_at', 'related_id'])
      if (query) {
        if (row.withheld || !terms.length) continue
        const fields = [row.question, row.answer, row.topic].map((value) => String(value ?? '').toLocaleLowerCase('ru'))
        if (!terms.every((term) => fields.some((field) => field.includes(term)))) continue
      }
      matches.push(row.withheld ? row : clipped(row, { answer: 400, question: 200 }))
      if (matches.length === max) break
    }
    return matches
  })

  const lessons = ({ project = null, limit } = {}) => run((db) => {
    const clauses = [], args = []; where(clauses, args, 'project', proj(project))
    return db.prepare(`SELECT id, project, signature, problem, cause_status, fix_status, occurrences, retired, skill_id, last_seen FROM lessons ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY occurrences DESC, id DESC LIMIT ${lim(limit)}`).all(...args).map((r) => guarded(r, { problem: 300 }))
  })

  const skills = ({ project = null, limit } = {}) => run((db) => {
    const clauses = [], args = []; where(clauses, args, 'project', proj(project))
    return db.prepare(`SELECT id, project, name, status, changes_world, uses, successes, failures, lesson_id, updated_at FROM skills ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY uses DESC, id DESC LIMIT ${lim(limit)}`).all(...args).map((r) => guarded({ ...r, successRate: r.uses ? Math.round((r.successes / r.uses) * 100) : null }))
  })

  /** Change history: the audit trail (who did what to which record; it never holds knowledge text). */
  const history = ({ project = null, limit } = {}) => run((db) => {
    const clauses = [], args = []; where(clauses, args, 'project', proj(project))
    return db.prepare(`SELECT id, at, principal, via, action, project, target, target_id, outcome FROM memory_audit ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ${lim(limit)}`).all(...args).map((r) => guarded(r))
  })

  /** Same project and same question key, different answers, both active. */
  const contradictions = () => run((db) => {
    const groups = db.prepare("SELECT project, qkey FROM knowledge WHERE status = 'active' AND qkey <> '' GROUP BY project, qkey HAVING count(DISTINCT answer) > 1 LIMIT 50").all()
    return groups.map(({ project, qkey }) => ({ project: safe(project) ? project : null, qkey: safe(qkey) ? clip(qkey, 120) : null, records: db.prepare(`SELECT ${KNOWLEDGE_FIELDS} FROM knowledge WHERE status = 'active' AND project = ? AND qkey = ? ORDER BY id LIMIT 10`).all(project, qkey).map((r) => {
      const row = knowledgeRow(r, { answer: 300, question: 160 }, ['topic', 'status', 'provenance', 'retired_reason', 'review_after', 'expires_at', 'related_id'])
      if (!row.withheld) delete row.project
      return row
    }) }))
  })

  const stale = () => run((db) => {
    const t = now().toISOString()
    return db.prepare(`SELECT ${KNOWLEDGE_FIELDS} FROM knowledge WHERE status = 'active' AND ((review_after IS NOT NULL AND review_after < ?) OR (expires_at IS NOT NULL AND expires_at < ?)) ORDER BY COALESCE(review_after, expires_at) LIMIT 100`).all(t, t).map((r) => knowledgeRow(r, { answer: 200, question: 160 }, ['topic', 'status', 'confidence', 'provenance', 'retired_reason', 'related_id']))
  })

  const archive = ({ project = null, limit } = {}) => run((db) => {
    const clauses = ["status <> 'active'"], args = []; where(clauses, args, 'project', proj(project))
    return db.prepare(`SELECT ${KNOWLEDGE_FIELDS} FROM knowledge WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ${lim(limit)}`).all(...args).map((r) => knowledgeRow(r, { answer: 200, question: 160 }, ['topic', 'confidence', 'provenance', 'review_after', 'expires_at']))
  })

  /** Which records are used and how it ended (memory_usage), and recurring errors (episodes of kind error by signature). */
  const usage = () => run((db) => ({
    offered: db.prepare("SELECT target, target_id, count(*) n FROM memory_usage WHERE event = 'offered' GROUP BY 1, 2 ORDER BY n DESC LIMIT 20").all().map((r) => guarded(r)),
    outcomes: grouped(db.prepare('SELECT event k, count(*) n FROM memory_usage GROUP BY 1').all()),
    errors: db.prepare("SELECT signature, project, count(*) n, max(created_at) last FROM episodes WHERE kind = 'error' AND signature <> '' GROUP BY 1, 2 ORDER BY n DESC LIMIT 20").all().map((r) => {
      const row = guarded(r)
      return row.withheld ? row : { ...row, id: row.signature }
    }),
  }))

  return { overview, search, lessons, skills, history, contradictions, stale, archive, usage }
}
