/** The bridge's project-scoped memory for non-dialog callers. The caller authenticates the principal before invoking it. */
import { createHash } from 'node:crypto'
import { createMandatoryRules } from './mandatoryRules.mjs'
import { isSecretName } from './computer.mjs'
import { hasCredential, inspect } from './contentGuard.mjs'
import { dotVisible, redactDotRecord } from './dotGate.mjs'
import { DB, LIMITS, PROJECTS, KnowledgeError, ftsQuery } from './knowledge.mjs'
import { signatureOf } from './memoryText.mjs'
import { isVzPersonalTurn } from './vzPrivacy.mjs'

const leadProjects = ['jarvis', 'tech', 'helpers', 'yug-transfer']
const agentProjects = ['tech', 'helpers', 'yug-transfer']
const externalAgents = new Set(['dot', 'chatgpt'])
const principal = (id, role, read = [], write = [], confirm = [], actFor = []) =>
  Object.freeze({ id, role, read: Object.freeze([...read]), write: Object.freeze([...write]),
    confirm: Object.freeze([...confirm]), actFor: Object.freeze([...actFor]) })

export const DEFAULT_PRINCIPALS = Object.freeze([
  principal('owner', 'owner', PROJECTS, PROJECTS, PROJECTS),
  principal('claude', 'lead', leadProjects, leadProjects, ['tech', 'helpers']),
  ...['codex', 'qwen', 'gpt'].map((id) => principal(id, 'agent', leadProjects, agentProjects)),
  ...[...externalAgents].map((id) => principal(id, 'agent', agentProjects, agentProjects)),
  ...['instagram', 'yug-dev'].map((id) => principal(id, 'agent', ['yug-transfer'], ['yug-transfer'])),
  principal('hub', 'gateway', [], [], [], ['codex', 'qwen', 'gpt', 'antigravity', 'dot', 'chatgpt']),
])

const allowed = (p, right, project) =>
  PROJECTS.includes(project) && (project !== 'shared' || p.role === 'owner') && p[right]?.includes(project)
function identity(configured, p) {
  const caller = configured.get(typeof p === 'string' ? p : p?.id)
  if (caller?.role === 'gateway') {
    const agent = configured.get(p?.actFor)
    const who = agent?.role === 'agent' && caller.actFor?.includes(agent.id) ? agent : null
    return { who, caller, via: caller.id }
  }
  const who = caller === p || (caller?.role !== 'owner' && p?.actFor == null) ? caller : null
  return { who, caller, via: '' }
}

export function canReadRule(executor, project) {
  const who = DEFAULT_PRINCIPALS.find((p) => p.id === executor)
  return Boolean(who && allowed(who, 'read', project))
}

function proposeRule(rules, who, draft) {
  if (!who || !['agent', 'lead', 'owner'].includes(who.role)) return fail(403, 'no-propose')
  if (!allowed(who, 'write', draft.project)) return fail(403, 'no-write')
  try {
    const rule = rules.propose(draft, who.id)
    if (rule.status !== 'draft') return fail(409, 'rule-version-already-reviewed')
    return { ok: true, outcome: 'draft-proposed', id: rule.id, version: rule.version }
  } catch {
    return fail(422, 'invalid-rule-draft')
  }
}

export function createRuleProposer(rules) {
  const configured = new Map(DEFAULT_PRINCIPALS.map((p) => [p.id, p]))
  return (caller, draft) => proposeRule(rules, identity(configured, caller).who, draft)
}

// Solutions are question/answer records; recommendations are notes until reviewed.
const kinds = new Map([
  ['fact', 'fact'], ['rule', 'rule'], ['decision', 'decision'], ['solution', 'qa'],
  ['recommendation', 'note'], ['owner-instruction', 'rule'],
])
const tables = new Map([['knowledge', 'knowledge'], ['lesson', 'lessons'], ['skill', 'skills']])
const openCandidate = {
  knowledge: "status = 'active' AND confidence = 'unverified'",
  lesson: "retired = 0 AND fix_status <> 'verified'",
  skill: "status = 'hypothesis'",
}

const fail = (status, code) => ({ ok: false, status, code })

// In 'any' mode a task description is searched by its content words: «the», «и», «для» match every record.
const STOP = new Set(('a an and are as at be by can do does for from has have how i if in into is it its may must no not of on or ' +
  'our so than that the their then there these this to was we were what when where which who why will with without you your ' +
  'write add make use using also only each every all any more most new old one two please ' +
  'и в во на не что как для по с со к ко из у о об от до за же ли бы то это этот эта эти так также или а но да нет ' +
  'его её их мы вы он она они я ты при без над под про через после перед чтобы если когда где кто какой какая какие ' +
  'нужно надо можно сделай сделать напиши написать проверь проверить').split(' '))
export function contentWords(text) {
  const seen = new Set()
  for (const w of String(text).toLowerCase().match(/[\p{L}\d]+/gu) ?? []) {
    if (w.length < 3 || STOP.has(w) || /^\d+$/.test(w)) continue
    seen.add(w)
    if (seen.size === 12) break
  }
  return [...seen].join(' ')
}
const tidy = (text) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim()

function field(input, name, max, required = false) {
  const value = input[name] ?? ''
  if (typeof value !== 'string') throw new KnowledgeError('bad-input', name)
  const text = tidy(value)
  if (required && !text) throw new KnowledgeError('empty', name)
  if (text.length > max) throw new KnowledgeError('too-long', name)
  return text
}

function checkText(input) {
  for (const [name, value] of Object.entries(input)) {
    if (isSecretName(name)) throw new KnowledgeError('secret', name)
    if (value == null || name === 'id') continue
    if (typeof value !== 'string') throw new KnowledgeError('bad-input', name)
    const cleaned = tidy(value)
    if (hasCredential(value, cleaned)) throw new KnowledgeError('secret', name)
    // vzPrivacy recognizes tool markers. It cannot recognize unmarked names in prose.
    if (isVzPersonalTurn(cleaned.split(/[^\w]+/))) throw new KnowledgeError('personal-vz', name)
  }
}

function guardSubmission(input, owner) {
  const reasons = new Set()
  let badField
  for (const [name, value] of Object.entries(input)) {
    if (isSecretName(name)) reasons.add('secret')
    if (value == null || (name === 'id' && typeof value !== 'string')) continue
    if (typeof value !== 'string') {
      badField ??= name
      continue
    }
    for (const reason of inspect(value).reasons) {
      if (!owner || reason === 'secret' || reason === 'injection') reasons.add(reason)
    }
  }
  if (!reasons.size && badField !== undefined) throw new KnowledgeError('bad-input', badField)
  return [...reasons]
}

function redactDotValue(value) {
  if (typeof value === 'string') return redactDotRecord(value)
  if (Array.isArray(value)) return value.map(redactDotValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, redactDotValue(field)]))
  }
  return value
}

function collectItem(who, item, items, withheld) {
  if (externalAgents.has(who.id)) {
    if (!dotVisible(item)) withheld.push([item.target, item.id])
    else items.push(redactDotValue(item))
  } else if (who.role !== 'owner' && Object.values(item).flat().some((value) => typeof value === 'string' && !inspect(value).ok)) {
    withheld.push([item.target, item.id])
  } else {
    items.push(item)
  }
}

/**
 * Pass an authenticated principal id, or { id, actFor: agentId } for a gateway.
 * The internal dialog can pass its configured owner object. An id alone never selects the owner.
 */
export function createMemoryApi({ kb, mem, principals = DEFAULT_PRINCIPALS, now = () => new Date(), log = () => {} }) {
  const db = kb?.[DB]
  if (kb?.schemaVersion !== 3 || !db || mem?.kb !== kb) throw new KnowledgeError('needs-migration', 'the memory API needs schema 3 and its memory store')
  const rules = createMandatoryRules(db, { projects: PROJECTS, inspect, now })
  const configured = new Map(principals.map((p) => [p.id, p]))
  const audit = db.prepare(`
    INSERT INTO memory_audit (at, principal, via, action, project, target, target_id, outcome, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const findKey = db.prepare('SELECT project, target, target_id FROM memory_submission_keys WHERE principal = ? AND key_hash = ?')
  const saveKey = db.prepare('INSERT INTO memory_submission_keys VALUES (?, ?, ?, ?, ?)')
  const stores = { knowledge: kb, lesson: mem.lessons, skill: mem.skills }
  const author = (p) => `${p.role === 'lead' ? 'lead' : 'agent'}:${p.id}`
  const rulesOnly = (p, project) => p.role === 'agent' && project === 'jarvis'


  function run(action, p, input, fn) {
    const { who, caller, via } = identity(configured, p)
    const entry = {
      project: PROJECTS.includes(input?.project) ? input.project : '',
      target: '', id: null, detail: '',
    }
    const nested = db.isTransaction
    let started = false
    try {
      db.exec(nested ? 'SAVEPOINT memory_api' : 'BEGIN IMMEDIATE')
      started = true
      let result = fail(403, 'no-principal')
      if (who) {
        db.exec('SAVEPOINT memory_operation')
        try {
          result = fn(who, input ?? {}, entry)
          db.exec('RELEASE memory_operation')
        } catch (err) {
          db.exec('ROLLBACK TO memory_operation; RELEASE memory_operation')
          const code = err instanceof KnowledgeError ? err.code : 'internal'
          if (code === 'internal') log('[memory-api] operation failed')
          result = fail(code === 'internal' ? 500 : ['secret', 'personal-vz'].includes(code) ? 422 : 400, code)
        }
      }
      const auditAction = result.ok ? action : result.status === 403 ? 'denied' : 'rejected'
      audit.run(now().toISOString(), who?.id ?? caller?.id ?? '', via, auditAction, entry.project,
        entry.target, entry.id, result.outcome ?? result.code, entry.detail)
      db.exec(nested ? 'RELEASE memory_api' : 'COMMIT')
      return result
    } catch (err) {
      if (started && db.isTransaction) db.exec(nested ? 'ROLLBACK TO memory_api; RELEASE memory_api' : 'ROLLBACK')
      log('[memory-api] audit or transaction failed')
      return fail(500, 'internal')
    }
  }

  function search(who, input, entry) {
    const { project, limit = 5 } = input
    if (!allowed(who, 'read', project)) return fail(403, 'no-read')
    if (!Number.isSafeInteger(limit) || limit < 1) return fail(400, 'bad-limit')
    // 'any' ranks records sharing some of the words (a task description); 'all' (default) wants every word.
    const text = field(input, 'text', LIMITS.question)
    const query = input.mode === 'any' ? ftsQuery(contentWords(text), 'any') : ftsQuery(text, 'all')
    const max = Math.min(limit, 10)
    const items = []
    const withheld = []
    const external = externalAgents.has(who.id)
    const externalTransfer = external && project === 'yug-transfer'
    const filters = {
      knowledge: `t.status = 'active' AND t.confidence = 'verified' AND t.provenance IN ('user-explicit','user-confirmed')
        AND (t.expires_at IS NULL OR t.expires_at > ?)${rulesOnly(who, project) ? " AND t.kind = 'rule'" : ''}`,
      // Only a verified lesson is confirmed experience — the same rule as the owner's counts (codex audit 07.12.2026).
      lesson: "t.retired = 0 AND t.fix <> '' AND t.fix_status = 'verified'",
      skill: "t.status = 'verified'",
    }
    if (query) {
      // Every kind competes on relevance (bm25): a task about a procedure gets the skill, not the first table's rows.
      const found = []
      for (const [target, table] of tables) {
        if ((externalTransfer || rulesOnly(who, project)) && target !== 'knowledge') break
        const scope = externalTransfer ? "(t.project = ? OR (t.project = 'shared' AND t.topic = 'цены'))" : 't.project = ?'
        const metadata = external ? ', t.source, t.evidence, t.task_ref' : ''
        const rows = db.prepare(`
          SELECT t.id${metadata}, bm25(${table}_fts) AS score FROM ${table}_fts JOIN ${table} t ON t.id = ${table}_fts.rowid
          WHERE ${table}_fts MATCH ? AND ${scope} AND ${filters[target]}
          ORDER BY score, t.id
        `).iterate(query, project, ...(target === 'knowledge' ? [now().toISOString()] : []))
        // A withheld match leaves room for the next eligible result of the same kind.
        let kept = 0
        for (const { id, score, source, evidence, task_ref: taskRef } of rows) {
          const before = items.length
          const item = { ...stores[target].get(id), target }
          if (external) Object.assign(item, { source, evidence, taskRef })
          collectItem(who, item, items, withheld)
          if (items.length > before) {
            found.push({ item: items.pop(), score })
            if (++kept === max) break
          }
        }
      }
      found.sort((a, b) => a.score - b.score || a.item.id - b.item.id)
      items.push(...found.slice(0, max).map((f) => f.item))
    }
    const returned = items.map(({ target, id }) => [target, id])
    entry.detail = JSON.stringify(withheld.length ? { returned, withheld } : returned)
    return { ok: true, outcome: 'ok', items, ...(who.role === 'owner' ? {} : { withheld: withheld.length }) }
  }

  function submit(who, input, entry) {
    const { project, type } = input
    if (!allowed(who, 'write', project)) return fail(403, 'no-write')
    const kind = kinds.get(type)
    const target = kind ? 'knowledge' : type === 'lesson' || type === 'error' ? 'lesson' : type === 'skill' ? 'skill' : ''
    entry.target = target
    const reasons = guardSubmission(input, who.role === 'owner')
    if (reasons.length) {
      entry.detail = JSON.stringify({ reasons })
      return fail(422, reasons.includes('secret') ? 'secret' : reasons.includes('injection') ? 'injection' : 'personal')
    }
    if (!target) return fail(400, 'bad-type')
    const text = field(input, 'text', target === 'lesson' ? LIMITS.question : LIMITS.answer, true)
    const question = field(input, 'question', LIMITS.question)
    const topic = field(input, 'topic', LIMITS.topic)
    const evidence = field(input, 'evidence', LIMITS.question)
    const taskRef = field(input, 'taskRef', LIMITS.topic)
    const key = input.key ?? ''
    if (key.length > LIMITS.question) return fail(400, 'too-long')
    const keyHash = key && createHash('sha256').update(key).digest('hex')
    const previous = keyHash && findKey.get(who.id, keyHash)
    if (previous) {
      if (!allowed(who, 'write', previous.project)) return fail(403, 'no-write')
      return submitted(entry, previous.project, previous.target, previous.target_id, 'duplicate')
    }

    const provenance = 'extracted'
    const source = author(who)
    let record
    if (target === 'knowledge') {
      record = kb.add({ kind, project, topic, question: question || topic, answer: text, provenance, source, trackCandidate: true })
      if (!record.duplicate) {
        db.prepare('UPDATE knowledge SET evidence = ?, task_ref = ? WHERE id = ?').run(evidence, taskRef, record.id)
      }
    } else if (target === 'lesson') {
      // A titled report describes a problem and proposes a fix. An untitled one describes the problem itself.
      const problem = question || topic || text
      const cause = field(input, 'cause', LIMITS.question)
      const fix = field(input, 'fix', LIMITS.question) || (question || topic ? text : '')
      const same = mem.lessons.bySignature(signatureOf(problem), { project })
      record = same ? { ...same, duplicate: true } : mem.lessons.record({ project, problem })
      if (!same) {
        if (cause) mem.lessons.setCause(record.id, cause, { provenance })
        if (fix) mem.lessons.setFix(record.id, fix, { provenance })
        db.prepare('UPDATE lessons SET source = ?, evidence = ?, task_ref = ?, provenance = ? WHERE id = ?')
          .run(source, evidence, taskRef, provenance, record.id)
      }
    } else {
      const name = topic || question || text.slice(0, LIMITS.topic)
      if (name.length > LIMITS.topic) return fail(400, 'too-long')
      // The skill store limits individual steps to 500 characters.
      const steps = (input.text.match(/[^\r\n]+/g) ?? []).map(tidy).filter(Boolean)
      if (steps.length > 40 || steps.some((step) => step.length > LIMITS.question)) return fail(400, 'too-long')
      // How to tell it worked, what comes out and where it stops: a procedure without a check is not a skill.
      const checks = field(input, 'checks', LIMITS.question)
      if (!checks) return fail(400, 'skill-needs-checks')
      record = mem.skills.add({ project, name, appliesWhen: question || name, steps, provenance,
        expected: field(input, 'expected', LIMITS.question), limits: field(input, 'limits', LIMITS.question), checks })
      if (!record.duplicate) {
        db.prepare('UPDATE skills SET source = ?, evidence = ?, task_ref = ? WHERE id = ?').run(source, evidence, taskRef, record.id)
      }
    }
    if (keyHash) saveKey.run(who.id, keyHash, project, target, record.id)
    return submitted(entry, project, target, record.id, record.duplicate ? 'duplicate' : record.relatedId ? 'conflict' : 'candidate', record.relatedId)
  }

  function submitted(entry, project, target, id, outcome, relatedId = null) {
    Object.assign(entry, { project, target, id })
    return { ok: true, status: outcome === 'duplicate' ? 200 : 201, outcome, target, id, relatedId }
  }

  function review(who, input, entry) {
    const { id, target = 'knowledge', decision } = input
    if (!tables.has(target) || !Number.isSafeInteger(id) || id < 1) return fail(400, 'bad-target')
    Object.assign(entry, { target, id })
    const row = db.prepare(`SELECT *, (${openCandidate[target]}) AS candidate FROM ${tables.get(target)} WHERE id = ?`).get(id)
    if (!row) return fail(404, 'not-found')
    entry.project = row.project
    if (!allowed(who, 'confirm', row.project)) return fail(403, 'no-confirm')
    if (!['confirm', 'reject', 'archive', 'restore'].includes(decision)) return fail(400, 'bad-decision')
    if ((decision === 'archive' || decision === 'restore') && who.role !== 'owner') return fail(403, 'owner-required')
    // Nothing archived is lost: the owner brings it back (owner TZ 06.12.2026). Only a record that is in the archive.
    const archived = target === 'knowledge' ? row.status === 'retired' : target === 'lesson' ? row.retired === 1 : row.status === 'retired'
    if (decision === 'restore' && !archived) return fail(409, 'not-archived')
    // No self-confirmation for helpers and Claude; the owner is the authority over the memory (codex audit 07.12.2026).
    if (who.role !== 'owner' && decision === 'confirm' && (row.source === `agent:${who.id}` || row.source === `lead:${who.id}`)) return fail(403, 'self')
    if (decision !== 'archive' && decision !== 'restore' && !row.candidate) return fail(409, 'not-candidate')
    checkText(input)
    const evidence = field(input, 'evidence', LIMITS.question)
    // The note goes into the audit: no personal data or instructions there either (the owner's own words excepted).
    const noteReasons = inspect(evidence).reasons.filter((r) => who.role !== 'owner' || r === 'secret')
    if (noteReasons.length) {
      entry.detail = JSON.stringify({ reasons: noteReasons })
      return fail(422, noteReasons.includes('secret') ? 'secret' : noteReasons.includes('injection') ? 'injection' : 'personal')
    }
    if ((decision === 'archive' || decision === 'restore') && !evidence) return fail(400, 'reason-required')
    if (who.role === 'lead' && !evidence) return fail(400, 'evidence-required')
    // How it was checked is the reviewer's own note (secret-checked above), kept with the decision in the audit.
    entry.detail = JSON.stringify({ evidence })
    if (decision === 'confirm') {
      if (target === 'knowledge') kb.confirm(id)
      if (target === 'skill') mem.skills.verify(id, { provenance: 'user-confirmed' })
      if (target === 'lesson') {
        if (!row.fix) return fail(400, 'no-fix')
        if (!evidence) return fail(400, 'evidence-required')
        mem.lessons.setFix(id, row.fix, { provenance: 'user-confirmed', verification: evidence, regressionTest: row.regression_test })
      }
    } else if (decision === 'restore') {
      const at = now().toISOString()
      // Back in use as it was; a skill comes back as a hypothesis, to be confirmed again.
      if (target === 'knowledge') db.prepare("UPDATE knowledge SET status = 'active', retired_reason = NULL, updated_at = ? WHERE id = ?").run(at, id)
      if (target === 'lesson') db.prepare('UPDATE lessons SET retired = 0, updated_at = ? WHERE id = ?').run(at, id)
      if (target === 'skill') {
        try {
          db.prepare("UPDATE skills SET status = 'hypothesis', updated_at = ? WHERE id = ?").run(at, id)
        } catch {
          return fail(409, 'name-in-use')
        }
      }
    } else {
      if (target === 'knowledge') kb.retire(id, evidence.slice(0, LIMITS.topic) || 'review-rejected')
      if (target === 'skill') mem.skills.retire(id)
      if (target === 'lesson') db.prepare('UPDATE lessons SET retired = 1, updated_at = ? WHERE id = ?').run(now().toISOString(), id)
    }
    return { ok: true, outcome: { confirm: 'confirmed', reject: 'rejected', archive: 'archived', restore: 'restored' }[decision], target, id }
  }

  function candidates(who, { project }, entry) {
    if (!allowed(who, 'confirm', project)) return fail(403, 'no-confirm')
    const items = []
    const withheld = []
    for (const [target, table] of tables) {
      const rows = db.prepare(`
        SELECT id, source, evidence, task_ref FROM ${table} WHERE project = ? AND ${openCandidate[target]}
          AND source NOT IN (?, ?) ORDER BY id
      `).all(project, ...(who.role === 'owner' ? ['\u0000', '\u0000'] : [`agent:${who.id}`, `lead:${who.id}`]))
      for (const row of rows) {
        collectItem(who, { ...stores[target].get(row.id), target, source: row.source,
          evidence: row.evidence, taskRef: row.task_ref }, items, withheld)
      }
    }
    entry.detail = JSON.stringify({ count: items.length, ...(withheld.length ? { withheld } : {}) })
    return { ok: true, outcome: 'ok', items, ...(who.role === 'owner' ? {} : { withheld: withheld.length }) }
  }

  return {
    proposeRule: (p, input) => run('propose-rule', p, input, (who, draft, entry) => {
      const result = proposeRule(rules, who, draft)
      if (result.ok) Object.assign(entry, { target: 'mandatory-rule', id: result.id, detail: String(result.version) })
      return result
    }),
    search: (p, input) => run('search', p, input, search),
    submit: (p, input) => run('submit', p, input, submit),
    review: (p, input) => run('review', p, input, review),
    candidates: (p, input) => run('candidates', p, input, candidates),
  }
}
