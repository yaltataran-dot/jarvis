/**
 * JARVIS's memory beyond the knowledge base: what he is doing, what happened,
 * how a thing is done, and what went wrong before.
 *
 * All of it lives in knowledge.db next to the knowledge (schema 2), so there is
 * one file to back up, one to restore and one migration. Four parts:
 *
 *   tasks     working memory — the task under way: its goal, stage, the steps
 *             done and still to do, its limits, the next step. Survives a
 *             restart; a new task starts empty, it never inherits another's.
 *   episodes  what happened, in order: a request, the context used, an action,
 *             a result, an error, a fix, the user's feedback. Bounded — see
 *             EPISODES_MAX — and repeats are not written twice.
 *   skills    procedures that have worked: when they apply, the steps, what
 *             should come out, the limits, how to check. Data to read, never
 *             run: a skill that changes files, services or access is still
 *             done through the bridge's ordinary tools and their gates.
 *   lessons   the error → cause → fix chain. A cause or a fix is a hypothesis
 *             until the user confirms it; only a verified fix can become a
 *             verified skill.
 *
 * The same rule as knowledge.mjs: TRUST IS DERIVED, NEVER PASSED IN. Callers
 * say who is speaking (`provenance`); only the user's own word verifies.
 * Stored text is data — never executed, never an instruction, never a grant of
 * any right. Credentials are refused (skills, lessons) or blanked (episodes,
 * tasks, which record what happened and must not lose the event).
 */
import { DB, DEFAULT_PROJECT, KnowledgeError, LIMITS, PROJECTS, PROVENANCE, questionKey } from './knowledge.mjs'
import { autolearnSignature } from './autolearn.mjs'
import { redact } from './computer.mjs'
import { overlap, signatureOf, stemQuery, stems } from './memoryText.mjs'

const isAutolearnMark = (e) => e.kind === 'status' && e.signature.startsWith('autolearn:') && e.outcome === 'ok'
const USER = new Set(['user-explicit', 'user-confirmed'])

export const TASK_STATUSES = ['active', 'paused', 'interrupted', 'failed', 'done', 'cleared']
/** A task still open: one that can be picked up again. */
const OPEN = ['active', 'paused', 'interrupted']
export const EPISODE_KINDS = ['request', 'context', 'action', 'result', 'error', 'fix', 'feedback', 'status']

/** Per project: eligible episodes beyond this are dropped, oldest first. */
// A safety net only: the owner's policy (06.12.2026) keeps history 180 days and retention() prunes it with
// analysis first. ~30 turns a day plus autolearn marks is ~8 000 rows in 180 days; 5 000 would have cut history
// short — and blindly. 20 000 rows is about 10 MB.
export const EPISODES_MAX = 20_000
const RETENTION_DAYS = 180
const capWarningDays = new WeakMap()
/** The same event again within this long is not a new episode. */
export const REPEAT_MS = 60_000
/** Working memory keeps only the last few messages, each cut short. */
export const RECENT_MAX = 8
const FIELD = 500
const LONG = 2000
const LIST_MAX = 40

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

const tidy = (v) => String(v ?? '').replace(CONTROL, '').replace(/\s+/g, ' ').trim()

/** A phone number, in the ways it is written or dictated: the history never keeps one (the dispatcher's clients are not ours to store). */
const PHONE = /(?<![\d])(?:\+?[78][\s\-().]*)?(?:\(?\d{3}\)?[\s\-.]*)\d{3}[\s\-.]*\d{2}[\s\-.]*\d{2}(?![\d])/g

/** For records of what happened: a credential or a phone number becomes [скрыто] / [телефон], and the event is still recorded. */
const blank = (v, max = FIELD) => redact(tidy(v)).replace(PHONE, '[телефон]').slice(0, max)

/** For procedures and lessons, which are knowledge: a credential refuses the whole record. */
function strict(v, max, field, { required = false } = {}) {
  const text = tidy(v)
  if (!text) {
    if (required) throw new KnowledgeError('empty', `${field} is empty`)
    return ''
  }
  if (text.length > max) throw new KnowledgeError('too-long', `${field} is longer than ${max} characters`)
  if (redact(text) !== text) throw new KnowledgeError('secret', `${field} looks like a credential and was not stored`)
  return text
}

function projectOf(p) {
  const project = p ?? DEFAULT_PROJECT
  if (!PROJECTS.includes(project)) throw new KnowledgeError('bad-project', `unknown project "${project}"`)
  return project
}

const scopeList = (project) => (project === 'shared' ? ['shared'] : [project, 'shared'])
const marks = (n) => Array.from({ length: n }, () => '?').join(',')

function provenanceOf(p) {
  if (!PROVENANCE.includes(p)) throw new KnowledgeError('bad-provenance', `unknown provenance "${p}"`)
  return p
}

const parse = (json, fallback) => {
  try {
    return JSON.parse(json)
  } catch {
    return fallback
  }
}

const list = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v])

const toTask = (r) =>
  r ? {
    id: r.id,
    project: r.project,
    goal: r.goal,
    stage: r.stage,
    status: r.status,
    ...{ done: [], pending: [], constraints: [], recent: [], next: '', ...parse(r.state, {}) },
    lastError: r.last_error,
    result: r.result,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    closedAt: r.closed_at,
  } : null

const toEpisode = (r) =>
  r ? {
    id: r.id, project: r.project, taskId: r.task_id, kind: r.kind, summary: r.summary, detail: r.detail,
    signature: r.signature, outcome: r.outcome, createdAt: r.created_at,
  } : null

const toSkill = (r) =>
  r ? {
    id: r.id, project: r.project, name: r.name, appliesWhen: r.applies_when, steps: parse(r.steps, []),
    expected: r.expected, limits: r.limits, checks: r.checks, changesWorld: Boolean(r.changes_world),
    status: r.status, verified: r.status === 'verified', provenance: r.provenance, lessonId: r.lesson_id,
    uses: r.uses, successes: r.successes, failures: r.failures,
    createdAt: r.created_at, updatedAt: r.updated_at, verifiedAt: r.verified_at,
  } : null

const toLesson = (r) =>
  r ? {
    id: r.id, project: r.project, signature: r.signature, problem: r.problem, conditions: r.conditions,
    cause: r.cause, causeStatus: r.cause_status, fix: r.fix, fixStatus: r.fix_status,
    verification: r.verification, regressionTest: r.regression_test, occurrences: r.occurrences,
    skillId: r.skill_id, firstSeen: r.first_seen, lastSeen: r.last_seen, fixedAt: r.fixed_at, updatedAt: r.updated_at,
  } : null

/** Queue old requests before pruning. Autolearn can finish after this pass. */
// One window for everything that drops history: the one the memory was created with (codex review j-20261206-c040d3).
export function retention(mem, { days = mem.retentionDays ?? RETENTION_DAYS, autolearn, log = () => {} } = {}) {
  for (const e of mem.episodes.pendingRequests({ days })) {
    autolearn?.enqueue({ project: e.project, text: e.summary }, { recheck: true })
  }
  const report = mem.episodes.prune({ days })
  log(`[retention] deleted ${report.deleted}, pending ${report.pending.length}`)
  return report
}

/**
 * The memory over an open knowledge base (openKnowledge). Shares its
 * connection and its clock.
 * @param {object} kb
 * @param {object} [o]
 * @param {() => Date} [o.now]
 * @param {number} [o.episodesMax]
 * @param {number} [o.retentionDays]
 */
export function createMemory(kb, { now = () => new Date(), episodesMax = EPISODES_MAX, retentionDays = RETENTION_DAYS } = {}) {
  const db = kb?.[DB]
  if (!db) throw new KnowledgeError('no-db', 'createMemory needs a knowledge base from openKnowledge')
  // Its tables exist only in schema 2, and opening never migrates.
  if (kb.needsMigration) {
    throw new KnowledgeError('needs-migration', 'the memory needs knowledge.db schema 2; this file is schema 1 — migrate it explicitly: node scripts/memory.mjs migrate')
  }
  const stamp = () => now().toISOString()

  const tx = (fn) => {
    // Inside a trial run (bridge/vzPrivacy.mjs trialRun) the work nests as a savepoint and goes back with the trial.
    if (db.isTransaction) {
      db.exec('SAVEPOINT tx')
      try {
        const out = fn()
        db.exec('RELEASE tx')
        return out
      } catch (err) {
        // Unless SQLite already ended the whole transaction itself: then there is nothing to go back to.
        if (db.isTransaction) {
          db.exec('ROLLBACK TO tx')
          db.exec('RELEASE tx')
        }
        throw err
      }
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  const one = (sql, ...p) => db.prepare(sql).get(...p)
  const all = (sql, ...p) => db.prepare(sql).all(...p)
  const run = (sql, ...p) => db.prepare(sql).run(...p)
  const cap = (n, max = LIST_MAX) => Math.min(Math.max(1, Number(n) || 10), max)

  const needTask = (id) => {
    const r = one('SELECT * FROM tasks WHERE id = ?', id)
    if (!r) throw new KnowledgeError('not-found', `no task ${id}`)
    return r
  }
  const needSkill = (id) => {
    const r = one('SELECT * FROM skills WHERE id = ?', id)
    if (!r) throw new KnowledgeError('not-found', `no skill ${id}`)
    return r
  }
  const needLesson = (id) => {
    const r = one('SELECT * FROM lessons WHERE id = ?', id)
    if (!r) throw new KnowledgeError('not-found', `no lesson ${id}`)
    return r
  }

  /** Candidates by any stem, then kept only if enough of the stems really are there. */
  const similar = (table, text, project, { limit = 5, min = 0.5, fields, extra = '', params = [], exactProject = false } = {}) => {
    const want = stems(text)
    const match = stemQuery(want)
    if (!match) return []
    const scope = exactProject ? [projectOf(project)] : scopeList(projectOf(project))
    const rows = all(
      `SELECT t.*, bm25(${table}_fts) AS rank FROM ${table}_fts JOIN ${table} t ON t.id = ${table}_fts.rowid
        WHERE ${table}_fts MATCH ? AND t.project IN (${marks(scope.length)})${extra} ORDER BY rank LIMIT ?`,
      match, ...scope, ...params, cap(limit * 4, 80),
    )
    return rows
      .map((r) => ({ row: r, score: overlap(want, fields(r)) }))
      .filter((x) => x.score >= min)
      .sort((a, b) => b.score - a.score || a.row.rank - b.row.rank)
      .slice(0, limit)
  }

  // ------------------------------------------------------------------ episodes

  /**
   * Record an event, inside the caller's transaction. The same kind and
   * summary for the same task within REPEAT_MS is the same event and is not
   * written again (the existing one is returned). Beyond episodesMax per
   * project, the oldest eligible episodes go.
   */
  const insertEpisode = ({ project, taskId = null, kind, summary, detail = '', signature = null, outcome = null }) => {
    const p = projectOf(project)
    if (!EPISODE_KINDS.includes(kind)) throw new KnowledgeError('bad-kind', `unknown episode kind "${kind}"`)
    const s = blank(summary)
    if (!s) throw new KnowledgeError('empty', 'summary is empty')
    const d = blank(detail, LONG)
    const sig = signature == null ? signatureOf(s) : blank(signature, 120)
    const since = new Date(now().getTime() - REPEAT_MS).toISOString()
    const mark = isAutolearnMark({ kind, signature: sig, outcome }) ? sig : null
    const same = one(
      'SELECT * FROM episodes WHERE project = ? AND kind = ? AND summary = ? AND task_id IS ? AND created_at >= ? AND (? IS NULL OR signature = ?) ORDER BY id DESC LIMIT 1',
      p, kind, s, taskId, since,
      mark, mark,
    )
    if (same) return toEpisode(same)
    const info = run(
      'INSERT INTO episodes (project, task_id, kind, summary, detail, signature, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      p, taskId, kind, s, d, sig, outcome == null ? null : blank(outcome, 40), stamp(),
    )
    const count = one('SELECT COUNT(*) AS n FROM episodes WHERE project = ?', p).n
    const over = count - episodesMax
    if (over > 0) {
      const { deleted } = pruneEpisodes(retentionDays, { project: p, limit: over })
      if (deleted < over) {
        const day = stamp().slice(0, 10)
        if (capWarningDays.get(db) !== day) {
          capWarningDays.set(db, day)
          console.warn(`[memory] episodes over cap ${count - deleted}, kept for the ${retentionDays}-day policy`)
        }
      }
    }
    return toEpisode(one('SELECT * FROM episodes WHERE id = ?', Number(info.lastInsertRowid)))
  }

  const cutoff = (days) => new Date(now().getTime() - days * 86_400_000).toISOString()
  const markKey = (e) => `${e.project}:${e.signature}`
  const requestMarkKey = (e) => `${e.project}:${autolearnSignature(e.project, e.summary)}`
  const autolearnMarks = () => new Set(all(
    "SELECT project, signature FROM episodes WHERE kind = 'status' AND outcome = 'ok' AND signature GLOB 'autolearn:*'",
  ).map(markKey))

  const pruneEpisodes = (days, { project, limit = Infinity, analyze }) => {
    const report = { deleted: 0, kept: { unanalysed: 0, referenced: 0, analyzer: 0 }, pending: [] }
    const old = all(
      `SELECT e.*, EXISTS (SELECT 1 FROM tasks t WHERE t.id = e.task_id)
                 OR EXISTS (SELECT 1 FROM lessons l WHERE l.project = e.project AND l.signature = e.signature)
                 AS referenced
         FROM episodes e WHERE created_at < ? ${project === undefined ? '' : 'AND e.project = ?'}
         ORDER BY ${project === undefined ? 'e.id' : 'e.created_at, e.id'}`,
      cutoff(days), ...(project === undefined ? [] : [project]),
    )
    if (!old.length) return report
    const marked = autolearnMarks()
    const consider = (e, hasSurvivingRequest) => {
      if (e.kind === 'request' && !marked.has(requestMarkKey(e))) {
        report.pending.push(e.id)
        report.kept.unanalysed++
      // learn.mjs logs a knowledge id on candidate/conflict feedback. The knowledge
      // related_id itself points to another knowledge row, never to an episode.
      } else if (e.referenced || hasSurvivingRequest || (e.kind === 'feedback' && ['candidate', 'conflict'].includes(e.outcome))) {
        report.kept.referenced++
      } else if (analyze?.(toEpisode(e)) === 'keep') {
        report.kept.analyzer++
      } else {
        report.deleted += run('DELETE FROM episodes WHERE id = ?', e.id).changes
      }
    }
    const requests = () => all(
      `SELECT project, summary FROM episodes WHERE kind = 'request' ${project === undefined ? '' : 'AND project = ?'}`,
      ...(project === undefined ? [] : [project]),
    )
    // When enforcing the cap, consider already orphaned marks in order with other history.
    const requestCounts = new Map()
    if (project !== undefined && old.some(isAutolearnMark)) {
      for (const e of requests()) {
        const key = requestMarkKey(e)
        requestCounts.set(key, (requestCounts.get(key) ?? 0) + 1)
      }
    }
    const deferred = []
    const marksByRequest = new Map()
    for (const e of old) {
      if (report.deleted >= limit) return report
      if (isAutolearnMark(e)) {
        if (project === undefined) {
          deferred.push(e)
          continue
        }
        const key = markKey(e)
        if (requestCounts.get(key) > 0) {
          if (!marksByRequest.has(key)) marksByRequest.set(key, [])
          marksByRequest.get(key).push(e)
          continue
        }
      }
      const deleted = report.deleted
      consider(e, false)
      if (report.deleted > deleted && e.kind === 'request' && requestCounts.size) {
        const key = requestMarkKey(e)
        const remaining = requestCounts.get(key) - 1
        requestCounts.set(key, remaining)
        if (remaining === 0) {
          for (const mark of marksByRequest.get(key) ?? []) {
            if (report.deleted >= limit) return report
            consider(mark, false)
          }
        }
      }
    }
    // Keep completion evidence for any request that survives this pass.
    if (deferred.length && report.deleted < limit) {
      const surviving = new Set(requests().map(requestMarkKey))
      for (const e of deferred) {
        if (report.deleted >= limit) break
        consider(e, surviving.has(markKey(e)))
      }
    }
    return report
  }

  const episodes = {
    /** Record an event — see insertEpisode. */
    add(e) {
      return tx(() => insertEpisode(e))
    },

    /** A task's story, in order. */
    forTask(taskId, { limit = 200 } = {}) {
      return all('SELECT * FROM episodes WHERE task_id = ? ORDER BY id LIMIT ?', taskId, cap(limit, 1000)).map(toEpisode)
    },

    recent({ project = null, kind = null, limit = 20 } = {}) {
      return all(
        `SELECT * FROM episodes WHERE (? IS NULL OR project = ?) AND (? IS NULL OR kind = ?) ORDER BY id DESC LIMIT ?`,
        project, project, kind, kind, cap(limit, 500),
      ).map(toEpisode)
    },

    /** Past events like this text, in this project (and shared), best first. */
    similar(text, { project = DEFAULT_PROJECT, limit = 5, kind = null, since = null, exactProject = false } = {}) {
      return similar('episodes', text, project, {
        limit,
        fields: (r) => `${r.summary} ${r.detail}`,
        exactProject,
        extra: (kind && EPISODE_KINDS.includes(kind) ? ` AND t.kind = '${kind}'` : '') +
          (since ? ' AND t.created_at >= ?' : ''),
        params: since ? [since] : [],
      }).map((x) => ({ ...toEpisode(x.row), score: x.score }))
    },

    /** First outcome of this request, stopping at the next request in the same stream. */
    outcomeFor(request) {
      // Task outcomes carry the task ID. Unlinked turn episodes only have order
      // to go by: look ahead at most 12 episodes and 10 minutes.
      const linked = request.taskId != null
      const window = linked ? '' : ' AND id <= ? AND created_at <= ?'
      const bounds = linked ? [] : [request.id + 12, new Date(Date.parse(request.createdAt) + 600_000).toISOString()]
      const row = one(
        `SELECT * FROM episodes WHERE project = ? AND id > ?
           AND (task_id IS ?${linked ? '' : " OR kind = 'request'"})${window}
           AND kind IN ('request', 'result', 'error', 'feedback') ORDER BY id LIMIT 1`,
        request.project, request.id, request.taskId, ...bounds,
      )
      return row?.kind === 'request' ? null : toEpisode(row)
    },

    /** How often a signature of this kind came up since `since`. */
    count({ project = DEFAULT_PROJECT, kind, signature, since }) {
      return one(
        'SELECT COUNT(*) AS n FROM episodes WHERE project = ? AND kind = ? AND signature = ? AND created_at >= ?',
        projectOf(project), kind, signature, since,
      ).n
    },

    /** Repeated signatures of a kind since `since`, most frequent first. */
    repeats({ project = null, kind, since, min = 2, limit = 20 }) {
      return all(
        `SELECT project, signature, COUNT(*) AS n, MIN(created_at) AS first, MAX(created_at) AS last, MAX(id) AS lastId
           FROM episodes WHERE kind = ? AND signature <> '' AND created_at >= ? AND (? IS NULL OR project = ?)
          GROUP BY project, signature HAVING n >= ? ORDER BY n DESC, last DESC LIMIT ?`,
        kind, since, project, project, min, cap(limit, 200),
      )
    },

    pendingRequests({ days = retentionDays } = {}) {
      const before = cutoff(days)
      const marked = autolearnMarks()
      return all("SELECT * FROM episodes WHERE kind = 'request' AND created_at < ? ORDER BY id", before)
        .filter((e) => !marked.has(requestMarkKey(e))).map(toEpisode)
    },

    /** Purge old history after checking extraction and the links used by schema 2. */
    prune({ days = retentionDays, analyze } = {}) {
      return tx(() => pruneEpisodes(days, { analyze }))
    },

    remove(id) {
      return run('DELETE FROM episodes WHERE id = ?', id).changes > 0
    },
  }

  // --------------------------------------------------------------------- tasks

  const writeState = (id, row, patch, extra = {}) => {
    const state = { ...parse(row.state, {}), ...patch }
    const cols = { state: JSON.stringify(state), updated_at: stamp(), ...extra }
    const keys = Object.keys(cols)
    run(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => cols[k]), id)
    return toTask(one('SELECT * FROM tasks WHERE id = ?', id))
  }

  const tasks = {
    /** A new task, with nothing carried over from any other. */
    start({ project, goal, stage = '', constraints = [], next = '', pending = [] }) {
      const p = projectOf(project)
      const g = blank(goal)
      if (!g) throw new KnowledgeError('empty', 'goal is empty')
      const at = stamp()
      const state = {
        done: [], pending: list(pending).map((x) => blank(x)).filter(Boolean), constraints: list(constraints).map((x) => blank(x)).filter(Boolean),
        recent: [], next: blank(next),
      }
      const info = run(
        "INSERT INTO tasks (project, goal, stage, status, state, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?, ?)",
        p, g, blank(stage, 120), JSON.stringify(state), at, at,
      )
      const t = toTask(one('SELECT * FROM tasks WHERE id = ?', Number(info.lastInsertRowid)))
      episodes.add({ project: p, taskId: t.id, kind: 'request', summary: g })
      return t
    },

    get(id) {
      return toTask(one('SELECT * FROM tasks WHERE id = ?', id))
    },

    /** The most recently touched open task of a project — what "continue" picks up after a restart. */
    current(project = DEFAULT_PROJECT) {
      return toTask(
        one(`SELECT * FROM tasks WHERE project = ? AND status IN (${marks(OPEN.length)}) ORDER BY updated_at DESC, id DESC LIMIT 1`, projectOf(project), ...OPEN),
      )
    },

    list({ project = null, open = true, limit = 20 } = {}) {
      return all(
        `SELECT * FROM tasks WHERE (? IS NULL OR project = ?) ${open ? `AND status IN (${marks(OPEN.length)})` : ''} ORDER BY updated_at DESC, id DESC LIMIT ?`,
        project, project, ...(open ? OPEN : []), cap(limit, 200),
      ).map(toTask)
    },

    /**
     * Progress: a finished step, the stage, what is still to do, the next step,
     * a message worth keeping. Any of them; the rest stay as they were.
     */
    step(id, { done, stage, pending, next, message, constraints } = {}) {
      return tx(() => {
        const row = needTask(id)
        if (!OPEN.includes(row.status)) throw new KnowledgeError('closed', `task ${id} is ${row.status}`)
        const s = { ...{ done: [], pending: [], constraints: [], recent: [] }, ...parse(row.state, {}) }
        const patch = {}
        if (done) {
          patch.done = [...s.done, blank(done)].slice(-LIST_MAX)
          // A step that was pending and is now done leaves the pending list.
          patch.pending = s.pending.filter((x) => questionKey(x) !== questionKey(done))
        }
        if (pending !== undefined) patch.pending = list(pending).map((x) => blank(x)).filter(Boolean).slice(0, LIST_MAX)
        if (constraints !== undefined) patch.constraints = list(constraints).map((x) => blank(x)).filter(Boolean).slice(0, LIST_MAX)
        if (next !== undefined) patch.next = blank(next)
        if (message) patch.recent = [...s.recent, blank(message, 300)].slice(-RECENT_MAX)
        const t = writeState(id, row, patch, stage !== undefined ? { stage: blank(stage, 120), status: 'active' } : { status: 'active' })
        if (done) insertEpisode({ project: row.project, taskId: id, kind: 'action', summary: done })
        return t
      })
    },

    pause(id) {
      return tx(() => writeState(id, needTask(id), {}, { status: 'paused' }))
    },

    /** Stopped by something outside it — a restart, a dropped connection. Open, and says why. */
    interrupt(id, reason = '') {
      return tx(() => {
        const row = needTask(id)
        const t = writeState(id, row, {}, { status: 'interrupted', last_error: blank(reason) || null })
        insertEpisode({ project: row.project, taskId: id, kind: 'status', summary: `interrupted: ${blank(reason) || 'no reason given'}`, outcome: 'interrupted' })
        return t
      })
    },

    /** Picked up again: open as before, with its state. */
    resume(id) {
      return tx(() => {
        const row = needTask(id)
        if (!OPEN.includes(row.status)) throw new KnowledgeError('closed', `task ${id} is ${row.status}`)
        return writeState(id, row, {}, { status: 'active' })
      })
    },

    /** Failed: closed, with the error kept. */
    fail(id, error) {
      return tx(() => {
        const row = needTask(id)
        const t = writeState(id, row, {}, { status: 'failed', last_error: blank(error) || 'failed', closed_at: stamp() })
        insertEpisode({ project: row.project, taskId: id, kind: 'error', summary: blank(error) || 'failed', outcome: 'failed' })
        return t
      })
    },

    /** Done: the result is kept, the working state is cleared. */
    finish(id, result = '') {
      return tx(() => {
        const row = needTask(id)
        run("UPDATE tasks SET status = 'done', state = '{}', result = ?, updated_at = ?, closed_at = ? WHERE id = ?", blank(result) || null, stamp(), stamp(), id)
        insertEpisode({ project: row.project, taskId: id, kind: 'result', summary: blank(result) || 'done', outcome: 'ok' })
        return toTask(one('SELECT * FROM tasks WHERE id = ?', id))
      })
    },

    /** Dropped: the working state is cleared and the task closed, its episodes kept. */
    clear(id) {
      return tx(() => {
        needTask(id)
        run("UPDATE tasks SET status = 'cleared', state = '{}', updated_at = ?, closed_at = ? WHERE id = ?", stamp(), stamp(), id)
        return toTask(one('SELECT * FROM tasks WHERE id = ?', id))
      })
    },
  }

  // -------------------------------------------------------------------- skills

  const skills = {
    /**
     * A procedure. From anyone but the user it is a hypothesis; the user's own
     * makes it verified. The same name in the same project is not added twice.
     */
    add({ project, name, appliesWhen, steps, expected = '', limits = '', checks = '', changesWorld = false, provenance, lessonId = null }) {
      const p = projectOf(project)
      const pv = provenanceOf(provenance)
      const n = strict(name, 120, 'name', { required: true })
      const when = strict(appliesWhen, FIELD, 'appliesWhen', { required: true })
      const st = list(steps).map((x, i) => strict(x, FIELD, `step ${i + 1}`)).filter(Boolean)
      if (!st.length) throw new KnowledgeError('empty', 'a skill needs at least one step')
      const nkey = questionKey(n)
      const at = stamp()
      return tx(() => {
        const same = one("SELECT * FROM skills WHERE project = ? AND nkey = ? AND status <> 'retired'", p, nkey)
        if (same) return { ...toSkill(same), duplicate: true }
        const verified = USER.has(pv)
        const info = run(
          `INSERT INTO skills (project, name, nkey, applies_when, steps, expected, limits, checks, changes_world, status, provenance, lesson_id,
             created_at, updated_at, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          p, n, nkey, when, JSON.stringify(st), strict(expected, FIELD, 'expected'), strict(limits, FIELD, 'limits'), strict(checks, FIELD, 'checks'),
          changesWorld ? 1 : 0, verified ? 'verified' : 'hypothesis', pv, lessonId, at, at, verified ? at : null,
        )
        return toSkill(one('SELECT * FROM skills WHERE id = ?', Number(info.lastInsertRowid)))
      })
    },

    get(id) {
      return toSkill(one('SELECT * FROM skills WHERE id = ?', id))
    },

    list({ project = null, status = null, limit = 50 } = {}) {
      return all(
        'SELECT * FROM skills WHERE (? IS NULL OR project = ?) AND (? IS NULL OR status = ?) ORDER BY updated_at DESC, id DESC LIMIT ?',
        project, project, status, status, cap(limit, 200),
      ).map(toSkill)
    },

    /** The user vouches for a skill. The only way a hypothesis becomes verified. */
    verify(id, { provenance }) {
      if (!USER.has(provenanceOf(provenance))) throw new KnowledgeError('not-user', 'only the user can verify a skill')
      return tx(() => {
        needSkill(id)
        const at = stamp()
        run("UPDATE skills SET status = 'verified', provenance = 'user-confirmed', verified_at = ?, updated_at = ? WHERE id = ?", at, at, id)
        return toSkill(one('SELECT * FROM skills WHERE id = ?', id))
      })
    },

    /** It was used; did it give what it said it would? */
    used(id, { ok }) {
      return tx(() => {
        needSkill(id)
        run(`UPDATE skills SET uses = uses + 1, ${ok ? 'successes = successes + 1' : 'failures = failures + 1'}, updated_at = ? WHERE id = ?`, stamp(), id)
        return toSkill(one('SELECT * FROM skills WHERE id = ?', id))
      })
    },

    retire(id) {
      return tx(() => {
        needSkill(id)
        run("UPDATE skills SET status = 'retired', updated_at = ? WHERE id = ?", stamp(), id)
        return toSkill(one('SELECT * FROM skills WHERE id = ?', id))
      })
    },

    remove(id) {
      return run('DELETE FROM skills WHERE id = ?', id).changes > 0
    },

    /** Skills whose conditions read like this text, in this project and shared, not retired. */
    match(text, { project = DEFAULT_PROJECT, limit = 3, confirmedOnly = false } = {}) {
      return similar('skills', text, project, {
        limit,
        fields: (r) => `${r.name} ${r.applies_when}`,
        // A helper's unreviewed skill (memoryApi.mjs, source agent:/lead:) waits for review before the dialog sees it.
        extra: confirmedOnly ? " AND t.status = 'verified'" : " AND t.status <> 'retired'" + (kb.schemaVersion >= 3 ? " AND (t.status = 'verified' OR (t.source NOT LIKE 'agent:%' AND t.source NOT LIKE 'lead:%'))" : ''),
      }).map((x) => ({ ...toSkill(x.row), score: x.score }))
    },
  }

  // ------------------------------------------------------------------- lessons

  const lessons = {
    /**
     * An error happened. The same signature in the same project is the same
     * lesson: it is counted again, not duplicated. Returns the lesson.
     */
    record({ project, problem, conditions = '', signature = null, at = null, cause = '', fix = '', source = '', taskRef = '' }) {
      const p = projectOf(project)
      const pr = strict(problem, FIELD, 'problem', { required: true })
      const sig = signature == null ? signatureOf(pr) : tidy(signature).slice(0, 120)
      if (!sig) throw new KnowledgeError('empty', 'the problem has no words to recognise it by')
      const when = at ?? stamp()
      return tx(() => {
        const same = one('SELECT * FROM lessons WHERE project = ? AND signature = ?', p, sig)
        if (same) {
          run('UPDATE lessons SET occurrences = occurrences + 1, last_seen = ?, updated_at = ? WHERE id = ?', when, when, same.id)
          if (taskRef && kb.schemaVersion >= 3) run('UPDATE lessons SET task_ref = ? WHERE id = ?', taskRef, same.id)
          return toLesson(one('SELECT * FROM lessons WHERE id = ?', same.id))
        }
        const info = run(
          'INSERT INTO lessons (project, signature, problem, conditions, first_seen, last_seen, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          p, sig, pr, strict(conditions, FIELD, 'conditions'), when, when, when,
        )
        const id = Number(info.lastInsertRowid)
        if (cause || fix) {
          run(
            'UPDATE lessons SET cause = ?, cause_status = ?, fix = ?, fix_status = ? WHERE id = ?',
            strict(cause, FIELD, 'cause'), cause ? 'hypothesis' : 'none',
            strict(fix, LIMITS.answer + 'Правильно: '.length, 'fix'), fix ? 'hypothesis' : 'none', id,
          )
        }
        if (source && kb.schemaVersion >= 3) {
          run('UPDATE lessons SET source = ?, task_ref = ? WHERE id = ?', strict(source, FIELD, 'source'), taskRef, id)
        }
        return toLesson(one('SELECT * FROM lessons WHERE id = ?', id))
      })
    },

    get(id) {
      return toLesson(one('SELECT * FROM lessons WHERE id = ?', id))
    },

    bySignature(signature, { project = DEFAULT_PROJECT } = {}) {
      return toLesson(one('SELECT * FROM lessons WHERE project = ? AND signature = ?', projectOf(project), signature))
    },

    list({ project = null, limit = 50 } = {}) {
      return all('SELECT * FROM lessons WHERE (? IS NULL OR project = ?) ORDER BY last_seen DESC, id DESC LIMIT ?', project, project, cap(limit, 200)).map(toLesson)
    },

    /** A cause. Anyone may suggest one — as a hypothesis; only the user confirms it. */
    setCause(id, cause, { provenance }) {
      const pv = provenanceOf(provenance)
      const c = strict(cause, FIELD, 'cause', { required: true })
      return tx(() => {
        needLesson(id)
        run('UPDATE lessons SET cause = ?, cause_status = ?, updated_at = ? WHERE id = ?', c, USER.has(pv) ? 'confirmed' : 'hypothesis', stamp(), id)
        return toLesson(one('SELECT * FROM lessons WHERE id = ?', id))
      })
    },

    /**
     * A fix. From anyone but the user, or without a word on how it was checked,
     * it is a hypothesis. Verified needs both: the user, and the check.
     */
    setFix(id, fix, { provenance, verification = '', regressionTest = '' }) {
      const pv = provenanceOf(provenance)
      const how = strict(verification, FIELD, 'verification')
      const verified = USER.has(pv) && Boolean(how)
      const at = stamp()
      return tx(() => {
        const lesson = needLesson(id)
        // An existing owner correction can be as long as a knowledge answer.
        const f = strict(fix, fix === lesson.fix ? Math.max(FIELD, lesson.fix.length) : FIELD, 'fix', { required: true })
        run(
          'UPDATE lessons SET fix = ?, fix_status = ?, verification = ?, regression_test = ?, fixed_at = ?, updated_at = ? WHERE id = ?',
          f, verified ? 'verified' : 'hypothesis', how, strict(regressionTest, FIELD, 'regressionTest'), verified ? at : null, at, id,
        )
        return toLesson(one('SELECT * FROM lessons WHERE id = ?', id))
      })
    },

    /**
     * Turn a lesson into a skill. The skill is verified only if the lesson's
     * fix is and the user is the one doing it; otherwise it is a hypothesis.
     */
    toSkill(id, { name, appliesWhen, steps, expected = '', checks = '', limits = '', changesWorld = false, provenance }) {
      const l = needLesson(id)
      const pv = l.fix_status === 'verified' && USER.has(provenanceOf(provenance)) ? 'user-confirmed' : 'extracted'
      const s = skills.add({
        project: l.project, name, appliesWhen: appliesWhen || l.conditions || l.problem, steps: steps ?? [l.fix],
        expected, checks: checks || l.verification, limits, changesWorld, provenance: pv, lessonId: id,
      })
      run('UPDATE lessons SET skill_id = ?, updated_at = ? WHERE id = ?', s.id, stamp(), id)
      return s
    },

    remove(id) {
      return run('DELETE FROM lessons WHERE id = ?', id).changes > 0
    },

    /** Lessons about a problem like this text, in this project and shared. */
    match(text, { project = DEFAULT_PROJECT, limit = 3, confirmedOnly = false, includeAgentCandidates = false } = {}) {
      return similar('lessons', text, project, {
        limit,
        // Retired lessons, and a helper's lesson whose fix nobody has verified yet, stay out of the dialog.
        // The owner's review (memoryOwner.mjs «почему ты повторил ошибку») also sees helper candidates.
        extra: (confirmedOnly ? " AND (t.fix_status = 'verified' OR t.fix = '')" : '') +
          (kb.schemaVersion < 3 ? '' : includeAgentCandidates ? ' AND t.retired = 0'
            : " AND t.retired = 0 AND (t.fix_status = 'verified' OR (t.source NOT LIKE 'agent:%' AND t.source NOT LIKE 'lead:%'))"),
        fields: (r) => `${r.problem} ${r.conditions}`,
      }).map((x) => ({ ...toLesson(x.row), score: x.score }))
    },
  }

  return { kb, tasks, episodes, skills, lessons, now, transaction: tx, retentionDays }
}
