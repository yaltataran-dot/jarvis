/** The owner's review desk. The page and the dialog authenticate the owner before reaching it. */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DB, PROJECTS, questionKey } from './knowledge.mjs'
import { createMemoryApi, DEFAULT_PRINCIPALS } from './memoryApi.mjs'
import { buildManifest, checkHistory, fingerprint, installedManifest, readFloor } from './ruleManifest.mjs'
import { createUsageLog } from './memoryUsage.mjs'

const OWNER = DEFAULT_PRINCIPALS.find((p) => p.role === 'owner')
const TABLE = new Map([
  ['knowledge', ['knowledge', "status = 'active' AND confidence = 'unverified'", 'created_at', 'confirmed_at', 'related_id']],
  ['lesson', ['lessons', "retired = 0 AND fix_status <> 'verified'", 'first_seen', 'fixed_at', 'skill_id']],
  ['skill', ['skills', "status = 'hypothesis'", 'created_at', 'verified_at', 'lesson_id']],
])
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const DECISIONS = { confirm: 'Подтвердить', reject: 'Отклонить', archive: 'Архивировать', restore: 'Восстановить из архива' }
const LABELS = { knowledge: 'запись', lesson: 'урок', skill: 'навык' }
const fail = (status, code) => ({ ok: false, status, code })
const exactId = (id) => Number.isSafeInteger(id) && id > 0
const authorOf = (source) => /^(?:agent|lead):/.test(source) ? source.split(':')[1] : source
const titleOf = (record) => record.question || record.problem || record.name || record.answer

/** The owner's «сегодня» is a Moscow day (UTC+3, no DST), not a UTC one: 00:00–03:00 MSK fell into «вчера». */
const MSK_MS = 3 * 3600_000
/**
 * The project's own state (stage, acceptance, what is done and open, last checks), kept by the developer in
 * <knowledge dir>/project-status.json — a file, dated, not the model's guess. Missing or broken → said so.
 */
export function readProjectStatus(file) {
  try {
    const status = JSON.parse(readFileSync(file, 'utf8'))
    if (!status || typeof status !== 'object' || Array.isArray(status)) return { unavailable: 'Файл состояния проекта повреждён. Этап и проверки назвать нельзя.' }
    // Confirmed tasks leave the active list by themselves; the full list stays as the history (owner TZ 07.12.2026 §8).
    const tasks = Array.isArray(status.tasks) ? status.tasks : []
    return { source: `файл состояния проекта ${file}`, ...status,
      ...(tasks.length ? { activeTasks: tasks.filter((t) => t?.status !== 'closed'), closedTasks: tasks.filter((t) => t?.status === 'closed').length } : {}) }
  } catch {
    return { unavailable: 'Файла состояния проекта нет. Этап и результаты проверок назвать нельзя.' }
  }
}

/**
 * The owner's documents (ТЗ, reports, scenarios) as files in <knowledge dir>/docs — what «пришли ТЗ целиком» shows,
 * word for word, instead of the model writing a document it never had (live check 07.12.2026). Newest first.
 */
const DOC_NAME = /^[\p{L}\d][\p{L}\d ._-]{0,120}\.(?:md|txt)$/u
const DOC_MAX = 400 * 1024
export function listDocs(dir) {
  try {
    // Plain files only: a link in the folder could point outside it (codex audit 07.12.2026).
    return readdirSync(dir).filter((name) => DOC_NAME.test(name) && lstatSync(join(dir, name)).isFile()).map((name) => {
      const st = statSync(join(dir, name))
      const head = readFileSync(join(dir, name), 'utf8').slice(0, 600).split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '').trim() ?? name
      return { name, title: head.slice(0, 160), bytes: st.size, changed: st.mtime.toISOString() }
    }).filter((d) => d.bytes <= DOC_MAX).sort((a, b) => b.changed.localeCompare(a.changed))
  } catch {
    return []
  }
}
export function readDoc(dir, name) {
  const file = basename(String(name ?? ''))
  if (!DOC_NAME.test(file) || !listDocs(dir).some((d) => d.name === file)) return fail(404, 'no-such-document')
  if (!lstatSync(join(dir, file)).isFile()) return fail(404, 'no-such-document')
  const text = readFileSync(join(dir, file), 'utf8')
  return { ok: true, name: file, text, title: listDocs(dir).find((d) => d.name === file).title }
}

export const mskDay = (date) => new Date(date.getTime() + MSK_MS).toISOString().slice(0, 10)
const mskDayStart = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - MSK_MS).toISOString()
const mskDayEnd = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000 - MSK_MS).toISOString()
const ruDate = (day) => day.split('-').reverse().join('.')

/** Every state, in SQL, for the counts — the same rules as the API's queue and the panel (owner TZ 07.12.2026). */
const STATE = {
  knowledge: { table: 'knowledge', name: 'question', created: 'created_at', confirmedAt: 'confirmed_at',
    confirmed: "status = 'active' AND confidence <> 'unverified'", candidate: "status = 'active' AND confidence = 'unverified'", archived: "status <> 'active'" },
  lesson: { table: 'lessons', name: 'problem', created: 'first_seen', confirmedAt: 'fixed_at',
    confirmed: "retired = 0 AND fix_status = 'verified'", candidate: "retired = 0 AND fix_status <> 'verified'", archived: 'retired = 1' },
  skill: { table: 'skills', name: 'name', created: 'created_at', confirmedAt: 'verified_at',
    confirmed: "status = 'verified'", candidate: "status = 'hypothesis'", archived: "status NOT IN ('verified', 'hypothesis')" },
}
/** Who a usage line is about, in the owner's words. */
const WHO = { owner: 'диалог JARVIS', claude: 'Claude', codex: 'Codex', gpt: 'GPT', qwen: 'Qwen', antigravity: 'Antigravity', hub: 'хаб' }

export function createMemoryOwner({ kb, mem, now = () => new Date(), log, api = createMemoryApi({ kb, mem, now, log }), usage = createUsageLog(kb[DB]) }) {
  const db = kb[DB]
  const stores = { knowledge: kb, lesson: mem.lessons, skill: mem.skills }

  // How often a record was given to a task or a dialog, and how those ended (memory_usage) — counts only.
  const usageOf = (target, id) => {
    const counts = { offered: 0, succeeded: 0, failed: 0 }
    for (const r of db.prepare('SELECT event, COUNT(*) AS n FROM memory_usage WHERE target = ? AND target_id = ? GROUP BY event').all(target, id)) counts[r.event] = r.n
    return counts
  }

  function recordOf(target, row, record = stores[target].get(row.id)) {
    const status = row.retired ? 'retired' : row.status ?? row.fix_status
    return {
      usage: usageOf(target, row.id),
      ...record, target, status, candidate: Boolean(row.candidate), source: row.source,
      author: authorOf(row.source), relatedId: row.related, createdAt: row.created,
      confirmedAt: row.confirmed, evidence: row.evidence, taskRef: row.task_ref,
    }
  }

  function read({ target, id } = {}) {
    if (!TABLE.has(target) || !exactId(id)) return fail(400, 'exact-target-required')
    const [table, candidate, created, confirmed, related] = TABLE.get(target)
    const row = db.prepare(`SELECT *, (${candidate}) AS candidate, ${created} AS created,
      ${confirmed} AS confirmed, ${related} AS related FROM ${table} WHERE id = ?`).get(id)
    return row ? { ok: true, record: recordOf(target, row) } : fail(404, 'not-found')
  }

  function candidates({ project, type, author, source, relatedId, status } = {}) {
    if (project != null && !PROJECTS.includes(project)) return fail(400, 'bad-project')
    if (type != null && !TABLE.has(type)) return fail(400, 'bad-type')
    const items = []
    for (const scope of project ? [project] : PROJECTS) {
      if (!status || status === 'candidate') {
        const queue = api.candidates(OWNER, { project: scope })
        if (!queue.ok) return queue
        for (const entry of queue.items) {
          if (type && entry.target !== type) continue
          // The API queue has the candidate contents. Read its status and links in the same shape as the history view.
          const { record } = read(entry)
          if (record?.candidate) items.push(record)
        }
      } else {
        for (const [target, [table, candidate, created, confirmed, related]] of TABLE) {
          if (type && target !== type) continue
          const rows = db.prepare(`SELECT *, (${candidate}) AS candidate, ${created} AS created,
            ${confirmed} AS confirmed, ${related} AS related FROM ${table} WHERE project = ? ORDER BY id DESC`).all(scope)
          for (const row of rows) items.push(recordOf(target, row))
        }
      }
    }
    const kept = items.filter((r) =>
      (!author || r.author === author || r.source === author) && (!source || r.source === source) &&
      (relatedId == null || r.relatedId === relatedId) && (!status || status === 'all' ||
      (status === 'candidate' ? r.candidate : r.status === status)))
    const byType = {}
    for (const r of kept) byType[r.target] = (byType[r.target] ?? 0) + 1
    // The count and what it covers travel with the list, so a spoken number matches the panel under the same filter.
    return { ok: true, total: kept.length, byType,
      scope: `${!status || status === 'candidate' ? 'все ожидающие подтверждения, без ограничения по дате' : `статус ${status}`}${project ? `, проект ${project}` : ', все проекты'}${type ? `, тип ${type}` : ', все типы'}`,
      items: kept }
  }

  function decide({ target, id, decision, evidence } = {}) {
    return api.review(OWNER, { target: target ?? '', id, decision,
      evidence: evidence ?? (target === 'lesson' && decision === 'confirm' ? 'Подтверждено владельцем' : '') })
  }

  function history() {
    return db.prepare(`SELECT id, at, principal, via, action, project, target, target_id AS targetId, outcome, detail
      FROM memory_audit WHERE action IN ('review', 'denied')
      ORDER BY id DESC LIMIT 50`).all()
  }

  /** Usage, counted the three ways the owner asked to keep apart (TZ 07.12.2026). */
  function usageSummary() {
    const by = {}
    for (const r of db.prepare(`SELECT principal, COUNT(DISTINCT task_ref) AS tasks,
        SUM(event = 'offered') AS offered, SUM(event = 'offered' AND detail = 'applied-claimed') AS claimed,
        SUM(event = 'succeeded') AS succeeded, SUM(event = 'failed') AS failed,
        SUM(event = 'offered' AND NOT EXISTS (SELECT 1 FROM memory_usage o WHERE o.task_ref = u.task_ref AND o.target = u.target
          AND o.target_id = u.target_id AND o.event IN ('succeeded', 'failed'))) AS open
        FROM memory_usage u GROUP BY principal`).all()) {
      by[WHO[r.principal] ?? r.principal] = { tasks: r.tasks, offered: r.offered, appliedClaimedByHelper: r.claimed,
        appliedSucceeded: r.succeeded, appliedFailed: r.failed, offeredNotConfirmed: r.open }
    }
    const last = db.prepare('SELECT task_ref, principal, MAX(at) AS at FROM memory_usage GROUP BY task_ref ORDER BY at DESC LIMIT 1').get()
    return {
      meaning: 'offered — запись выдана исполнителю в работу; appliedClaimedByHelper — исполнитель сам указал, что применил её (не проверено); appliedSucceeded/appliedFailed — исполнитель назвал её применённой и Claude подтвердил результат проверкой (успех/неудача); offeredNotConfirmed — выдана, но применение не подтверждено. Выданное не считается применённым.',
      byWho: by,
      lastTask: last ? { taskRef: last.task_ref, who: WHO[last.principal] ?? last.principal, at: last.at,
        records: usage.recent({ limit: 50 }).filter((e) => e.taskRef === last.task_ref).map((e) => ({ target: e.target, id: e.id, outcome: e.outcome })) } : null,
    }
  }

  /**
   * The memory as it is now, from the database itself: counts per type and state, everything waiting, today's changes
   * (Moscow day, said as such), the confirmed skills by name, and the usage. What the voice answers «какие навыки
   * ты освоил», «сколько знаний ждёт» from — never «нет» on the strength of a today-only list.
   */
  function inventory() {
    const day = mskDay(now())
    const from = mskDayStart(day)
    const to = mskDayEnd(day)
    const totals = {}
    const today = {}
    let pending = 0
    for (const [target, s] of Object.entries(STATE)) {
      const count = (where, extra = '', ...args) => db.prepare(`SELECT COUNT(*) AS n FROM ${s.table} WHERE (${where}) ${extra}`).get(...args).n
      totals[target] = { confirmed: count(s.confirmed), candidates: count(s.candidate), archived: count(s.archived) }
      pending += totals[target].candidates
      today[target] = { newCandidates: count(s.candidate, `AND ${s.created} >= ? AND ${s.created} < ?`, from, to),
        confirmed: count(s.confirmed, `AND ${s.confirmedAt} >= ? AND ${s.confirmedAt} < ?`, from, to) }
    }
    const skills = db.prepare(`SELECT id, project, name, uses, successes, failures FROM skills WHERE ${STATE.skill.confirmed} ORDER BY id`).all()
    return {
      ok: true, source: 'UKB knowledge.db, живые данные на момент запроса', at: now().toISOString(),
      totals, pendingAll: pending,
      today: { period: `сегодня, ${ruDate(day)} по московскому времени`, ...today },
      confirmedSkills: skills.map((s) => ({ id: s.id, project: s.project, name: s.name, uses: s.uses, successes: s.successes, failures: s.failures })),
      usage: usageSummary(),
    }
  }

  function learned({ author, type } = {}) {
    const day = mskDay(now())
    const result = candidates({ status: 'all', author, type })
    if (!result.ok) return result
    const confirmed = (r) => !r.candidate && Boolean(r.verified || r.fixStatus === 'verified') &&
      !['retired', 'superseded'].includes(r.status)
    const from = mskDayStart(day)
    const to = mskDayEnd(day)
    const all = inventory()
    return { ok: true,
      period: author ? `всё от ${author}, за всё время` : `только ${all.today.period}`,
      items: result.items
        .filter((r) => author ? confirmed(r) || r.candidate :
          // the same rule as inventory().today: confirmed now (not archived since), within the Moscow day
          (confirmed(r) && r.confirmedAt >= from && r.confirmedAt < to) || (r.candidate && r.createdAt >= from && r.createdAt < to))
        .sort((a, b) => Number(a.candidate) - Number(b.candidate))
        .map((r) => ({ ...r, learningStatus: r.candidate ? 'кандидат' : 'подтверждено' })),
      // So a short «today» list is never read as «there is nothing»: the whole memory, per type.
      allTime: { totals: all.totals, pendingAll: all.pendingAll, confirmedSkills: all.confirmedSkills.map((s) => s.name) } }
  }

  function used({ type, limit = 10 } = {}) {
    if (type != null && !TABLE.has(type)) return fail(400, 'bad-type')
    if (!exactId(limit)) return fail(400, 'bad-limit')
    const items = usage.recent({ target: type, limit }).map((event) => {
      const { record } = read({ target: event.target, id: event.id })
      return { ...event, who: WHO[event.principal] ?? event.principal, title: record && titleOf(record) }
    })
    // A filter by type that finds nothing is not an empty log: say what the log holds for the other types.
    const summary = usageSummary()
    return { ok: true, scope: type ? `только тип ${type}` : 'все типы: знания, уроки, навыки', items,
      ...(type && !items.length ? { otherTypes: db.prepare('SELECT COUNT(*) AS n FROM memory_usage').get().n } : {}), summary }
  }

  function whyRepeated(previous) {
    if (!previous?.text || !previous.project) return { ok: true, message: 'Нет предыдущего ответа для проверки.', items: [] }
    const options = { project: previous.project, includeAgentCandidates: true }
    const lessons = new Map()
    for (const text of [previous.text, previous.answer]) {
      if (text) for (const lesson of mem.lessons.match(text, options)) lessons.set(lesson.id, lesson)
    }
    const offered = new Set(usage.recent({ target: 'lesson', limit: 50 })
      .filter((event) => event.taskRef === previous.taskRef).map((event) => event.id))
    const at = previous.startedAt ?? previous.at
    const items = [...lessons.values()].filter((lesson) => Date.parse(lesson.firstSeen) <= at).map((lesson) => {
      const { record } = read({ target: 'lesson', id: lesson.id })
      const wasOffered = offered.has(lesson.id)
      const confirmed = wasOffered || Boolean(record.confirmedAt && Date.parse(record.confirmedAt) <= at)
      const explanation = wasOffered ? 'Урок был передан в контекст. Использовал ли его ответ, журнал не показывает.'
        : confirmed ? 'Подтверждённый урок был, но в контекст он не попал.'
          : 'Урок был кандидатом и не применялся.'
      return { id: lesson.id, title: lesson.problem, status: record.status, confirmed, offered: wasOffered, explanation }
    })
    return { ok: true, items, message: items.length ? undefined : 'Подходящего урока не было.' }
  }

  return { candidates, read, decide, history, learned, used, whyRepeated, inventory }
}

/** Stage the read-back for this turn. Only a successful reply puts it in the shared yes/no slot. */
export function prepareMemoryDecision(owner, { target, id, decision, evidence } = {}) {
  if (!TABLE.has(target) || !exactId(id)) return fail(400, 'exact-target-required')
  if (!Object.hasOwn(DECISIONS, decision)) return fail(400, 'bad-decision')
  if ((decision === 'archive' || decision === 'restore') && (typeof evidence !== 'string' || !evidence.trim())) return fail(400, 'reason-required')
  const result = owner.read({ target, id })
  if (!result.ok) return result
  const { record } = result
  if (decision === 'restore' && record.status !== 'retired') return fail(409, 'not-archived')
  if (decision !== 'archive' && decision !== 'restore' && !record.candidate) return fail(409, 'not-candidate')
  const readBack = `${DECISIONS[decision]} ${LABELS[target]} номер ${id}`
  const subject = titleOf(record)?.replace(/\s+/g, ' ').slice(0, 160)
  return { ok: true, readBack, subject, pending: { action: 'confirm', type: 'memory-review',
    input: { target, id, decision, evidence }, ttlMs: 120_000 } }
}

/** Did the answer say the record itself — at least half of its weighty words (stems), not only its number? */
export function subjectSaid(subject, answer) {
  const stems = (t) => (String(t ?? '').toLowerCase().normalize('NFC').match(/[\p{L}\d]{4,}/gu) ?? []).map((w) => w.slice(0, 5))
  const want = [...new Set(stems(subject))]
  if (!want.length) return true
  const heard = new Set(stems(answer))
  return want.filter((w) => heard.has(w)).length * 2 >= want.length
}

export function offerMemoryDecision(pending, proposal, answer, wasReadBack) {
  if (!proposal?.ok || pending.peek() || !wasReadBack(proposal.readBack, answer)) return false
  // Archiving and restoring change what is in use: the owner must have heard WHICH record, not just a number (codex audit).
  if (['archive', 'restore'].includes(proposal.pending?.input?.decision) && !subjectSaid(proposal.subject, answer)) return false
  pending.offer(proposal.pending)
  return true
}

export function settleMemoryDecision(owner, pending, text, { allowed = true } = {}) {
  if (pending.peek()?.type !== 'memory-review') return null
  const plain = ['да', 'yes'].includes(questionKey(text))
  const reply = pending.resolve(plain ? 'да' : text)
  if (reply?.answer === 'no') return { ok: true, outcome: 'declined' }
  if (!allowed || !plain || reply?.answer !== 'yes') return { ok: true, outcome: 'cancelled' }
  return owner.decide(reply.pending.input)
}

export function accessMode(env) {
  const dev = env.JARVIS_DEV_ACCESS === '1'
  return { dev, closed: !env.JARVIS_SITE_SECRET && !dev }
}

/**
 * Did this request come through the owner's site? Host, Origin and X-Forwarded-For can be written by any local
 * process (a helper's runner included), so they prove nothing. Caddy, behind the site password, sets
 * X-Jarvis-Site to a secret only it and the bridge know (JARVIS_SITE_SECRET; Caddy overwrites whatever a client
 * sent). A local development page is trusted only with JARVIS_MEMORY_OWNER_DEV=1.
 */
export function siteVerified(req, { secret = process.env.JARVIS_SITE_SECRET, allowDev = process.env.JARVIS_MEMORY_OWNER_DEV === '1' && !process.env.JARVIS_SITE_SECRET, devOrigin = () => false } = {}) {
  const got = req.headers?.['x-jarvis-site']
  if (typeof secret === 'string' && secret.length >= 32 && typeof got === 'string') {
    // Compare bytes of equal length only: equal character counts may differ in bytes (codex audit), and that throws.
    const a = Buffer.from(got)
    const b = Buffer.from(secret)
    if (a.length === b.length && timingSafeEqual(a, b)) return true
  }
  // A dev page may review memory only on a machine with no site secret at all (never in production).
  return allowDev && devOrigin(req.headers?.origin ?? '')
}

function prepareRuleDecision(rules, { id, version, decision }) {
  if (!rules) return fail(503, 'unavailable')
  if (!exactId(id) || !exactId(version)) return fail(400, 'exact-target-required')
  if (decision !== 'activate' && decision !== 'retire') return fail(400, 'bad-decision')
  const rule = rules.get(id, version)
  if (!rule) return fail(404, 'not-found')
  if (rule.status !== (decision === 'activate' ? 'draft' : 'active')) return fail(409, 'invalid-rule-transition')
  return { ok: true, readBack: `${decision === 'activate' ? 'Включить' : 'Отменить'} правило №${id}, версия ${version}`,
    subject: rule.text, record: rule }
}

function prepareReleaseDecision(rules, { decision }, env, now) {
  if (!rules) return fail(503, 'unavailable')
  if (decision !== 'approve') return fail(400, 'bad-decision')
  if (!env.JARVIS_RULES_FILE || !env.JARVIS_RULES_PUBKEY) return fail(503, 'unavailable')
  let prior
  try {
    const floor = readFloor(env.JARVIS_RULES_FLOOR)
    let published
    try {
      published = lstatSync(env.JARVIS_RULES_FILE)
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
      if (floor) return fail(503, 'missing-published-release')
    }
    if (published) {
      const current = installedManifest(env)
      prior = current.manifest
      if (floor) checkHistory(current, { ...floor, environment: prior.environment })
    }
  } catch {
    return fail(503, 'invalid-published-release')
  }
  const record = buildManifest({ environment: env.JARVIS_RULES_ENV ?? 'jarvis', active: rules.active(), prior, now: new Date(now) })
  const release = fingerprint(record)
  return { ok: true, readBack: `Утвердить выпуск №${record.seq}`, subject: release, record, fingerprint: release }
}

/** The owner's review over HTTP: only from the site (siteVerified), with an allowed Origin, JSON only. */
export function createMemoryOwnerHttp({ owner, rules, rulesStatus, originAllowed, devOrigin, log = () => {}, verify = (req, options) => siteVerified(req, { devOrigin, ...options }), env = process.env, now = () => Date.now(), ttlMs = 120_000 }) {
  // A decision needs a confirmation the server issued for exactly that operation (prepare → decide): bound to
  // target, id and decision, valid for two minutes, usable once. The site password alone does not decide anything.
  const confirmations = new Map()
  const opKey = ({ target, id, version, decision, fingerprint }) => JSON.stringify([target, id, version, decision, fingerprint])
  function prepare(input) {
    const t = now()
    for (const [k, v] of confirmations) if (v.expires <= t) confirmations.delete(k)
    if (confirmations.size > 50) return fail(429, 'too-many-pending')
    const proposal = input.target === 'mandatory-rule' ? prepareRuleDecision(rules, input) :
      input.target === 'mandatory-release' ? prepareReleaseDecision(rules, input, env, t) :
      owner ? prepareMemoryDecision(owner, input) : fail(503, 'unavailable')
    if (!proposal.ok) return proposal
    const token = randomBytes(24).toString('base64url')
    // What runs later is what was prepared here, evidence included — not what the second request says.
    const { target, id, version, decision, evidence } = input
    confirmations.set(token, { op: opKey(proposal.fingerprint ? { ...input, fingerprint: proposal.fingerprint } : input),
      manifest: proposal.fingerprint ? proposal.record : undefined, input: { target, id, version, decision, evidence }, expires: t + ttlMs })
    return { ok: true, readBack: proposal.readBack, subject: proposal.subject, ...(proposal.fingerprint ? { fingerprint: proposal.fingerprint } : {}), ...(proposal.record ? { record: proposal.record } : {}), confirmToken: token, expiresAt: new Date(t + ttlMs).toISOString() }
  }
  function decideConfirmed(input) {
    const token = typeof input.confirmToken === 'string' ? input.confirmToken : ''
    const entry = confirmations.get(token)
    confirmations.delete(token)
    if (!entry || entry.expires <= now()) return fail(403, 'confirmation-required')
    if (entry.op !== opKey(input)) return fail(403, 'confirmation-mismatch')
    const { target, id, version, decision } = entry.input
    if (target === 'mandatory-release') return rules.approveRelease(entry.manifest)
    return target === 'mandatory-rule' ? rules.decide(id, version, decision) : owner.decide(entry.input)
  }
  return async (req, res, cors = {}) => {
    const send = (status, data) => {
      res.writeHead(status, { ...cors, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    const origin = req.headers.origin
    if (typeof origin !== 'string' || !originAllowed(origin) || !LOOPBACK.has(req.socket?.remoteAddress) || !verify(req)) {
      return send(403, fail(403, 'site-only'))
    }
    if (req.method !== 'POST') return send(405, fail(405, 'method'))
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return send(415, fail(415, 'json-required'))
    }
    try {
      let body = ''
      req.setEncoding?.('utf8')
      for await (const chunk of req) {
        body += chunk
        if (Buffer.byteLength(body) > 4096) return send(413, fail(413, 'too-large'))
      }
      let input
      try {
        input = JSON.parse(body)
      } catch {
        return send(400, fail(400, 'bad-json'))
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) return send(400, fail(400, 'bad-input'))
      if (['mandatory-rule', 'mandatory-release'].includes(input.target) && !verify(req, { allowDev: false })) {
        return send(403, fail(403, 'site-only'))
      }
      const result = req.url === '/owner/memory/decide' ? decideConfirmed(input) :
        req.url === '/owner/memory/prepare' ? prepare(input) :
        input.type === 'mandatory-rule' && rules ? { ok: true, items: rules.list(), manifest: rulesStatus?.() } :
        !owner ? fail(503, 'unavailable') :
        input.history === true ? { ok: true, history: owner.history() } : owner.candidates(input)
      return send(result.ok ? 200 : result.status, result)
    } catch {
      log('[memory-owner] request failed')
      return send(500, fail(500, 'internal'))
    }
  }
}
