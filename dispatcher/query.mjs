/**
 * What JARVIS may ask the dispatcher store. The file is opened read-only and `query_only` is on, so no call here can write, run
 * DDL or migrate; every statement is parameterised; every parameter is checked first. Each answer says where it came from, which
 * record, when that record was read and whether it can still be trusted, and a miss never claims more than "not among the
 * records stored": the store only knows that the whole dispatcher is covered once a full pass is marked complete in `meta`.
 */
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { normLabel, normName, normPhone } from './normalize.mjs'
import { isSecret, scrub, WITHHELD } from './secrets.mjs'

const SOURCE = 'dispatcher.db'
const DEFAULT_STALE_HOURS = 48
const NEEDED = ['records', 'fields', 'fields_fts', 'people', 'record_people', 'crawl_runs', 'meta']
const ROLES = ['client', 'driver']

class QueryError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
const bad = (code, message) => {
  throw new QueryError(code, message)
}

const str = (v, what, max) => {
  if (typeof v !== 'string' || !v.trim()) bad('bad_param', `${what} is required`)
  const s = v.trim()
  if (s.length > max) bad('bad_param', `${what} is too long`)
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(s)) bad('bad_param', `${what} has control characters`)
  return s
}
const orderId = (v) => {
  if (typeof v !== 'string' && typeof v !== 'number') bad('bad_param', 'order number must be 1-12 digits')
  const s = String(v).trim()
  if (!/^\d{1,12}$/.test(s)) bad('bad_param', 'order number must be 1-12 digits')
  return s
}
const limitOf = (v, def = 20) => {
  if (v === undefined) return def
  if (!Number.isInteger(v) || v < 1 || v > 50) bad('bad_param', 'limit must be an integer from 1 to 50')
  return v
}
const roleOf = (v) => {
  if (!ROLES.includes(v)) bad('bad_param', `role must be one of ${ROLES.join(', ')}`)
  return v
}

/** Phone-like runs become «***1234» unless the caller asked for the full number. */
const maskText = (s) => String(s).replace(/\+?\d[\d\s()-]{8,}\d/g, (m) => `***${m.replace(/\D/g, '').slice(-4)}`)
const maskPhoneKey = (k) => (k ? `***${String(k).slice(-4)}` : null)

/** Open the store for reading. A missing or damaged file gives a reader whose every answer is the same honest failure. */
export function openQuery(path, { now = () => new Date(), staleHours = DEFAULT_STALE_HOURS } = {}) {
  let db = null
  let problem = null
  if (!existsSync(path)) problem = { error: 'db_missing', message: 'the dispatcher store file does not exist' }
  else {
    try {
      db = new DatabaseSync(path, { readOnly: true })
      db.exec('pragma query_only = on')
      const have = new Set(db.prepare("select name from sqlite_master where type = 'table'").all().map((r) => r.name))
      const missing = NEEDED.filter((t) => !have.has(t))
      if (missing.length) problem = { error: 'db_incomplete', message: `tables missing: ${missing.join(', ')}` }
    } catch (e) {
      problem = { error: 'db_corrupt', message: scrub(e.message) }
    }
  }
  if (problem && db) {
    try { db.close() } catch { /* already unusable */ }
    db = null
  }

  const q = (sql, ...a) => db.prepare(sql).all(...a).map((r) => ({ ...r }))
  const one = (sql, ...a) => {
    const r = db.prepare(sql).get(...a)
    return r ? { ...r } : undefined
  }

  const staleMs = staleHours * 3600 * 1000
  const age = (iso) => (iso ? now().getTime() - Date.parse(iso) : Infinity)

  function syncInfo() {
    const run = one("select max(finished_at) t from crawl_runs where state = 'done'")?.t ?? null
    const read = one("select max(fetched_at) t from records where state = 'ok'")?.t ?? null
    const meta = Object.fromEntries(q("select k, v from meta where k in ('full_sync_complete', 'full_sync_checked_at', 'full_sync_index_size', 'full_sync_unavailable')").map((r) => [r.k, r.v]))
    const stored = one("select count(*) n from records where entity_type = 'order' and state = 'ok'").n
    const num = (v) => (v === undefined || v === null || Number.isNaN(Number(v)) ? null : Number(v))
    return {
      lastSuccessfulRunAt: run, lastRecordReadAt: read, fullSyncConfirmed: meta.full_sync_complete === 'true', ordersStored: stored,
      // what the pass that set the flag saw: when, how many orders the panel knew, how many could not be opened; and OUR rule of staleness
      fullSyncCheckedAt: meta.full_sync_checked_at ?? null, indexSize: num(meta.full_sync_index_size), unavailableAtSource: num(meta.full_sync_unavailable), staleAfterHours: staleHours,
    }
  }

  /** Trust of one record: confirmed, stale (read longer ago than the limit) or unavailable (the page could not be read). */
  function trustOf(rec) {
    if (rec.state !== 'ok') return rec.state === 'gone' ? 'unavailable' : rec.state === 'unavailable' ? 'unavailable' : 'error'
    return age(rec.fetched_at) > staleMs ? 'stale' : 'confirmed'
  }

  function provenance(rec) {
    return { source: SOURCE, entityType: rec.entity_type, recordId: rec.source_id, section: rec.section ?? null, readAt: rec.fetched_at ?? null, trust: trustOf(rec) }
  }

  function field(f, { reveal, trust }) {
    const secret = f.state === 'withheld' || isSecret(f.name_raw, f.value_raw)
    let value = null
    if (!secret && f.state === 'present') value = reveal ? f.value_raw : maskText(f.value_raw)
    const status = secret ? 'withheld' : f.state === 'present' ? trust : f.state === 'not_found' ? 'absent' : f.state
    return {
      section: f.section, name: f.name_raw, key: f.name_norm, kind: f.value_kind, state: secret ? 'withheld' : f.state, status,
      value: secret ? WITHHELD : value,
    }
  }

  function people(recordId, reveal) {
    return q('select p.id personId, rp.role, rp.evidence, rp.confidence, p.weak, p.ambiguous, p.name_raw name, p.phone_key from record_people rp join people p on p.id = rp.person_id where rp.record_id = ? order by rp.role, p.id', recordId)
      .map((p) => ({
        personId: p.personId, role: p.role, name: p.name, phone: reveal ? p.phone_key : maskPhoneKey(p.phone_key),
        evidence: p.evidence, confidence: p.confidence, weak: !!p.weak, ambiguous: !!p.ambiguous,
        sameAsOthers: p.weak ? 'not established: matched on a name alone' : p.ambiguous ? 'flagged: this phone appears under more than one name' : 'by full phone in the same role',
      }))
  }

  const envelope = (data) => ({ ok: true, ...data, sync: syncInfo() })
  const miss = (what) => ({
    found: false, matches: [],
    note: `${what} was not found among the ${syncInfo().ordersStored} orders stored; ${syncInfo().fullSyncConfirmed ? 'a full pass is confirmed' : 'a full pass is NOT confirmed, so this does not mean the dispatcher has no such record'}`,
  })

  const guard = (fn) => (...args) => {
    if (problem) return { ok: false, error: problem.error, message: problem.message }
    try {
      return fn(...args)
    } catch (e) {
      if (e instanceof QueryError) return { ok: false, error: e.code, message: e.message }
      return { ok: false, error: 'db_error', message: scrub(e.message) }
    }
  }

  function ordersOfPeople(ids, role, limit) {
    if (!ids.length) return []
    const marks = ids.map(() => '?').join(',')
    return q(`select distinct r.source_id, r.fetched_at, r.state, r.entity_type, r.section, rp.role, rp.evidence, rp.confidence, rp.person_id personId from record_people rp join records r on r.id = rp.record_id where rp.person_id in (${marks}) and rp.role = ? and r.entity_type = 'order' order by r.source_id limit ?`, ...ids, role, limit)
  }

  const api = {
    available: !problem,
    problem,
    close: () => { if (db) db.close() },

    /** Last successful sync, store totals and what the source is known to offer. */
    status: guard(() => envelope({
      records: q('select entity_type, state, count(*) n from records group by 1, 2 order by 1, 2'),
      staleAfterHours: staleHours,
      capabilities: {
        history: { atSource: false, basis: 'docs/dispatcher-store.md: the card shows no change history', changesRecordedByUs: one('select count(*) n from record_history').n },
        tariffPrices: { atSource: false, basis: 'docs/dispatcher-store.md: prices per tariff are not shown; only the chosen tariff and cost of an order' },
      },
    })),

    /** One order by its exact number, with every stored field, its state and the people linked to it. */
    order: guard((id, { reveal = false } = {}) => {
      const sid = orderId(id)
      const rec = one("select * from records where entity_type = 'order' and source_id = ?", sid)
      if (!rec) return envelope({ query: { orderId: sid }, ...miss(`order ${sid}`) })
      const trust = trustOf(rec)
      const fields = q('select section, name_raw, name_norm, value_raw, value_norm, value_kind, state from fields where record_id = ? order by seq', rec.id).map((f) => field(f, { reveal, trust }))
      return envelope({ found: true, provenance: provenance(rec), trust, fields, people: people(rec.id, reveal), history: q('select changed_at, change, name_norm from record_history where record_id = ? order by id', rec.id) })
    }),

    /** Orders whose named, allowed field holds this value: exact by default, `contains` for a part. */
    byField: guard(({ name, value, mode = 'exact', limit } = {}) => {
      const n = normLabel(str(name, 'field name', 80))
      const v = str(value, 'value', 200)
      if (!['exact', 'contains'].includes(mode)) bad('bad_param', 'mode must be exact or contains')
      if (isSecret(n, '')) bad('field_not_allowed', 'this field is never stored or returned')
      const lim = limitOf(limit)
      const phone = normPhone(v)
      const rows = mode === 'exact'
        ? q("select r.*, f.name_norm, f.value_raw, f.value_kind from fields f join records r on r.id = f.record_id where (f.name_norm = ? or f.name_norm = ?) and f.state = 'present' and (f.value_raw = ? or f.value_norm = ? or f.value_norm = ?) order by r.source_id limit ?", n, `${n} *`, v, v, phone ?? v, lim + 1)
        : q("select r.*, f.name_norm, f.value_raw, f.value_kind from fields f join records r on r.id = f.record_id where (f.name_norm = ? or f.name_norm = ?) and f.state = 'present' and instr(f.value_raw, ?) > 0 order by r.source_id limit ?", n, `${n} *`, v, lim + 1)
      const found = rows.filter((r) => !isSecret(r.name_norm, r.value_raw)).map((r) => ({ ...provenance(r), field: r.name_norm, value: maskText(r.value_raw) }))
      const matches = found.slice(0, lim)
      return matches.length ? envelope({ found: true, ambiguous: new Set(matches.map((m) => m.recordId)).size > 1, truncated: found.length > lim, matches }) : envelope({ query: { field: n, mode }, ...miss(`a "${n}" matching the value`) })
    }),

    /** Full-text search over what is readable. Withheld values are not in the index and are filtered again here. */
    text: guard((text, { limit } = {}) => {
      const t = str(text, 'search text', 200)
      const lim = limitOf(limit)
      const words = t.replace(/["']/g, ' ').split(/\s+/).filter(Boolean).slice(0, 8).map((w) => `"${w.slice(0, 64)}"`)
      if (!words.length) bad('bad_param', 'search text has no words')
      const rows = q("select r.entity_type, r.source_id, r.section, r.state, r.fetched_at, f.name_raw, f.name_norm, f.value_raw, f.state fstate from fields_fts t join fields f on f.id = t.field_id join records r on r.id = t.record_id where fields_fts match ? and f.state = 'present' order by rank limit ?", words.join(' '), lim + 1)
      const found = rows.filter((r) => !isSecret(r.name_raw, r.value_raw)).map((r) => ({ ...provenance(r), field: r.name_norm, snippet: maskText(r.value_raw).slice(0, 160) }))
      const matches = found.slice(0, lim)
      return matches.length ? envelope({ found: true, ambiguous: new Set(matches.map((m) => m.recordId)).size > 1, truncated: found.length > lim, matches }) : envelope({ query: { words: words.length }, ...miss('that text') })
    }),

    /** People by full phone (one person per role) or by name (possibly several different people: never merged here). */
    people: guard(({ phone, name, reveal = false } = {}) => {
      if ((phone === undefined) === (name === undefined)) bad('bad_param', 'give either phone or name')
      let rows
      if (phone !== undefined) {
        const key = normPhone(str(phone, 'phone', 40))
        if (!key) bad('bad_param', 'not a full phone number')
        rows = q('select * from people where phone_key = ? order by id', key)
      } else rows = q('select * from people where name_norm = ? order by id', normName(str(name, 'name', 120)))
      const matches = rows.map((p) => ({
        personId: p.id, role: p.role, name: p.name_raw, phone: reveal ? p.phone_key : maskPhoneKey(p.phone_key), weak: !!p.weak, ambiguous: !!p.ambiguous,
        orders: one('select count(*) n from record_people where person_id = ?', p.id).n,
      }))
      if (!matches.length) return envelope({ query: phone !== undefined ? { by: 'phone' } : { by: 'name' }, ...miss('such a person') })
      return envelope({ found: true, ambiguous: matches.length > 1 || matches.some((m) => m.ambiguous), matches })
    }),

    /** Every stored order of one person (an id from `people`), each with the role, the basis and the confidence of the link. */
    ordersOfPerson: guard((personId, { limit } = {}) => {
      if (!Number.isInteger(personId) || personId < 1) bad('bad_param', 'person id must be a positive integer')
      const lim = limitOf(limit)
      const p = one('select * from people where id = ?', personId)
      if (!p) return envelope({ query: { by: 'personId' }, ...miss('such a person') })
      const rows = q("select r.*, rp.role vrole, rp.evidence, rp.confidence from record_people rp join records r on r.id = rp.record_id where rp.person_id = ? and r.entity_type = 'order' order by r.source_id limit ?", personId, lim + 1)
      const total = one("select count(distinct r.id) n from record_people rp join records r on r.id = rp.record_id where rp.person_id = ? and r.entity_type = 'order'", personId).n
      return envelope({
        found: true, truncated: rows.length > lim, totalStored: total,
        person: { personId: p.id, role: p.role, name: p.name_raw, weak: !!p.weak, ambiguous: !!p.ambiguous },
        orders: rows.slice(0, lim).map((o) => ({ ...provenance(o), via: { role: o.vrole, evidence: o.evidence, confidence: o.confidence } })),
        notes: p.weak ? ['this person is known by a name alone: other people may share it'] : p.ambiguous ? ['this phone appears under more than one name'] : [],
      })
    }),

    /** Other orders that share the client (or driver) of this one, each with the basis of the link. Name-only links are listed apart. */
    related: guard((id, role, { includeWeak = false, limit } = {}) => {
      const sid = orderId(id)
      const r = roleOf(role)
      const lim = limitOf(limit)
      const rec = one("select * from records where entity_type = 'order' and source_id = ?", sid)
      if (!rec) return envelope({ query: { orderId: sid, role: r }, ...miss(`order ${sid}`) })
      const mine = q('select p.id, p.weak, p.ambiguous from record_people rp join people p on p.id = rp.person_id where rp.record_id = ? and rp.role = ?', rec.id, r)
      if (!mine.length) return envelope({ found: true, provenance: provenance(rec), role: r, related: [], note: `no ${r} is recorded on order ${sid}` })
      const ids = mine.filter((p) => includeWeak || !p.weak).map((p) => p.id)
      const others = ordersOfPeople(ids, r, lim + 2).filter((o) => o.source_id !== sid)
      const rel = others.slice(0, lim)
      const total = ids.length ? one(`select count(distinct r.id) n from record_people rp join records r on r.id = rp.record_id where rp.person_id in (${ids.map(() => '?').join(',')}) and rp.role = ? and r.entity_type = 'order' and r.source_id != ?`, ...ids, r, sid).n : 0
      return envelope({
        found: true, provenance: provenance(rec), role: r, truncated: others.length > lim, totalStored: total,
        related: rel.map((o) => ({ ...provenance(o), via: { personId: o.personId, evidence: o.evidence, confidence: o.confidence } })),
        notes: [
          ...(mine.some((p) => p.ambiguous) ? ['this phone appears under more than one name: the link is by phone and is flagged, not merged'] : []),
          ...(mine.some((p) => p.weak) && !includeWeak ? ['a name-only link exists and was left out: a name alone does not make the same person'] : []),
        ],
      })
    }),
  }
  return api
}
