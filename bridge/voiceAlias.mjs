/**
 * Voice aliases: what the user has taught JARVIS a heard phrase means.
 *
 * Speech is misheard («открой проект ю в трансфер»), and a recogniser's habits
 * cannot all be listed in advance. The user corrects JARVIS once — «нет, я
 * сказал: открой проект Юг-Трансфер» — the page reads the corrected phrase with
 * its own catalogue of intents, asks whether to remember it, and on an explicit
 * «да» saves the pair: the phrase as heard → an intent and its parameters.
 *
 * THIS IS DATA, NEVER A COMMAND. The record holds a heard phrase and the id of
 * an intent from a closed list (INTENTS, the same list as the page's
 * src/lib/intents.ts — voice-alias.contract.json is the shared check). The page
 * runs only an intent it knows itself, with parameters it validates again; this
 * file never interprets a phrase, never builds code or SQL from one, and every
 * statement is parameterised. An unknown intent or a parameter outside its
 * schema is refused before anything is written.
 *
 * A record is a candidate until the user confirms it:
 *
 *   propose → candidate (found by nobody; waits for «да»)
 *   confirm → confirmed (the only status a lookup returns), with the proposal's
 *             token, within CONFIRM_MS of it — the page's «да» belongs to one
 *             question, not to any later phrase
 *   reject / remove → out of every lookup
 *
 * What it will not do: store a credential (redact), a stop or cancel word, a
 * phrase too short to be one, or more than PENDING_MAX waiting candidates;
 * give one phrase two live meanings (the second is a conflict, settled by hand,
 * and a spoken «да» cannot settle it); or ever answer on «close enough» — a
 * lookup is the whole normalised phrase or a miss.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { DB, KnowledgeError, questionKey } from './knowledge.mjs'
import { redact } from './computer.mjs'

/** The version of this contract, in every request and answer. */
export const CONTRACT = 1
export const SUPPORTED = [1]

/**
 * The intents a voice alias may point at, with the parameters each takes and
 * the values each may have. The page's catalogue (intents.ts) has the same
 * rows; voice-alias.contract.json is checked against both. Nothing outside
 * this list is stored, whatever the page sends.
 */
export const INTENTS = Object.freeze({
  'open-project': Object.freeze({ project: Object.freeze(['yug-transfer']) }),
})

export const STATUSES = ['candidate', 'confirmed', 'rejected']

export const LIMITS = { phrase: 200, minPhrase: 6, minWords: 2 }
/** More candidates than this waiting and new ones are refused, not piled up. */
export const PENDING_MAX = 50
/** A candidate not confirmed within this long can no longer be: «да» answers one question. */
export const CONFIRM_MS = 5 * 60_000
/** Candidates older than this are dropped the next time one is proposed. */
export const CANDIDATE_TTL_MS = 24 * 3_600_000

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/**
 * Words that stop or refuse. They cut the voice off and end the turn; no alias
 * may ever give them another meaning, and none may be made of one. The page
 * checks too (its STOP_ONLY); this is the server's own line.
 */
const RESERVED = new Set([
  'стоп', 'хватит', 'отмена', 'отмени', 'отбой', 'тихо', 'замолчи', 'молчи', 'достаточно', 'подожди', 'погоди', 'постой',
  'да', 'нет', 'stop', 'cancel', 'enough', 'quiet', 'wait',
])

/** For the contract test: the same words as the page's list in voice-alias.contract.json. */
export const RESERVED_WORDS = Object.freeze([...RESERVED])

const tidy = (v) => String(v ?? '').normalize('NFC').replace(CONTROL, '').replace(/\s+/g, ' ').trim()

/** A phrase to be stored: bounded, without a credential, with words in it. */
function phrase(v, field) {
  if (typeof v !== 'string') throw new KnowledgeError('bad-phrase', `${field} must be text`)
  const text = tidy(v)
  if (!text) throw new KnowledgeError('empty', `${field} is empty`)
  if (text.length > LIMITS.phrase) throw new KnowledgeError('too-long', `${field} is longer than ${LIMITS.phrase} characters`)
  if (redact(text) !== text) throw new KnowledgeError('secret', `${field} looks like a credential and was not stored`)
  return text
}

/**
 * The key a phrase is found by: the words, lower case, without punctuation. A
 * phrase that has none of its own — a stop word, one word, a few letters — is
 * not a phrase to be taught.
 */
export function keyOf(text) {
  const key = questionKey(text)
  const words = key ? key.split(' ') : []
  if (key.length < LIMITS.minPhrase || words.length < LIMITS.minWords) throw new KnowledgeError('too-short', 'a phrase to remember has at least two words')
  if (words.every((w) => RESERVED.has(w))) throw new KnowledgeError('reserved', 'a stop, a refusal or an answer is not a phrase to teach')
  if (RESERVED.has(key)) throw new KnowledgeError('reserved', 'a stop or a refusal is not a phrase to teach')
  return key
}

/**
 * The parameters of an intent, checked against its schema: only the keys it
 * has, each with a value it allows. Returns a fresh object (never the one
 * given); anything else throws.
 */
export function checkIntent(intent, params) {
  if (typeof intent !== 'string' || !Object.hasOwn(INTENTS, intent)) throw new KnowledgeError('bad-intent', 'unknown intent')
  const schema = INTENTS[intent]
  if (params === null || typeof params !== 'object' || Array.isArray(params)) throw new KnowledgeError('bad-params', 'parameters must be an object')
  const given = Object.keys(params)
  for (const key of given) if (!Object.hasOwn(schema, key)) throw new KnowledgeError('bad-params', `parameter "${key}" is not one of this intent's`)
  const out = {}
  for (const key of Object.keys(schema)) {
    const value = params[key]
    if (typeof value !== 'string' || !schema[key].includes(value)) throw new KnowledgeError('bad-params', `parameter "${key}" is missing or not allowed`)
    out[key] = value
  }
  return out
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const toAlias = (r, { token = false } = {}) =>
  r ? {
    id: r.id, contract: r.contract, rev: r.rev, project: r.project, heard: r.heard, corrected: r.corrected, intent: r.intent,
    params: JSON.parse(r.params), status: r.status, provenance: r.provenance, confirmedVia: r.confirmed_via,
    relatedId: r.related_id, uses: r.uses, createdAt: r.created_at, updatedAt: r.updated_at,
    confirmedAt: r.confirmed_at, lastUsedAt: r.last_used_at,
    ...(token ? { token: r.token } : {}),
  } : null

/**
 * The voice aliases over an open knowledge base (openKnowledge), in the same
 * file and on the same connection. Opening never creates its table: a file
 * that has none (schema 1, or a schema-2 file made before it) says so and is
 * migrated by hand.
 */
export function createVoiceAliases(kb, { now = () => new Date(), pendingMax = PENDING_MAX } = {}) {
  const db = kb?.[DB]
  if (!db) throw new KnowledgeError('no-db', 'createVoiceAliases needs a knowledge base from openKnowledge')
  if (kb.needsMigration) throw new KnowledgeError('needs-migration', 'voice aliases need knowledge.db schema 2; this file is schema 1 — migrate it explicitly: node scripts/memory.mjs migrate')
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'voice_aliases'").get()) {
    throw new KnowledgeError('needs-migration', 'this schema-2 file has no voice_aliases table (it was made before it); recreate it from a schema-1 copy with node scripts/memory.mjs migrate')
  }
  const stamp = () => now().toISOString()
  const one = (sql, ...p) => db.prepare(sql).get(...p)
  const all = (sql, ...p) => db.prepare(sql).all(...p)
  const run = (sql, ...p) => db.prepare(sql).run(...p)
  const tx = (fn) => {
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
  const need = (id) => {
    const r = Number.isInteger(id) ? one('SELECT * FROM voice_aliases WHERE id = ?', id) : null
    if (!r) throw new KnowledgeError('not-found', `no voice alias ${id}`)
    return r
  }

  return {
    /**
     * A phrase the user corrected, offered for saving. Only ever a candidate:
     * nothing is found by it until confirm(). Returns the proposal's id and the
     * token that confirm() needs.
     *  - already confirmed with the same meaning: nothing new, `duplicate`
     *  - already waiting with the same meaning: the same record, a fresh token
     *  - confirmed with another meaning: a candidate that points at it
     *    (`conflict`), which a spoken «да» cannot confirm
     */
    propose({ heard, corrected = '', intent, params }) {
      const said = phrase(heard, 'heard')
      const fixed = corrected === '' || corrected == null ? '' : phrase(corrected, 'corrected')
      const key = keyOf(said)
      if (fixed && keyOf(fixed) === key) throw new KnowledgeError('same-phrase', 'the corrected phrase is the one that was heard: nothing to teach')
      const meaning = checkIntent(intent, params)
      const text = JSON.stringify(meaning)
      return tx(() => {
        const at = stamp()
        run('DELETE FROM voice_aliases WHERE status = ? AND updated_at < ?', 'candidate', new Date(now().getTime() - CANDIDATE_TTL_MS).toISOString())
        const live = one("SELECT * FROM voice_aliases WHERE pkey = ? AND status = 'confirmed'", key)
        if (live && live.intent === intent && same(JSON.parse(live.params), meaning)) {
          return { ok: true, duplicate: true, id: live.id, status: 'confirmed' }
        }
        const waiting = one("SELECT * FROM voice_aliases WHERE pkey = ? AND status = 'candidate' AND intent = ? AND params = ?", key, intent, text)
        const token = randomBytes(16).toString('hex')
        if (waiting) {
          run('UPDATE voice_aliases SET token = ?, updated_at = ?, rev = rev + 1, related_id = ? WHERE id = ?', token, at, live?.id ?? null, waiting.id)
          return { ok: true, id: waiting.id, token, status: 'candidate', conflict: Boolean(live) }
        }
        const pending = one("SELECT COUNT(*) AS n FROM voice_aliases WHERE status = 'candidate'").n
        if (pending >= pendingMax) throw new KnowledgeError('too-many-pending', `${pending} candidates are already waiting; settle them first`)
        const info = run(
          `INSERT INTO voice_aliases (contract, project, heard, corrected, pkey, intent, params, status, provenance, token, related_id, created_at, updated_at)
           VALUES (?, 'shared', ?, ?, ?, ?, ?, 'candidate', 'extracted', ?, ?, ?, ?)`,
          CONTRACT, said, fixed, key, intent, text, token, live?.id ?? null, at, at,
        )
        return { ok: true, id: Number(info.lastInsertRowid), token, status: 'candidate', conflict: Boolean(live) }
      })
    },

    /**
     * The user's explicit «да» to the question that proposal asked. Needs the
     * proposal's token and comes within CONFIRM_MS of it. A conflicting
     * candidate is not confirmed this way.
     */
    confirm(id, token, { via = 'voice' } = {}) {
      return tx(() => {
        const r = need(id)
        if (r.status === 'confirmed') return { ok: true, already: true, id: r.id, status: 'confirmed' }
        if (r.status !== 'candidate') throw new KnowledgeError('not-a-candidate', `voice alias ${id} is ${r.status}`)
        if (via === 'voice') {
          const given = Buffer.from(String(token ?? ''))
          const have = Buffer.from(r.token ?? '')
          if (!r.token || given.length !== have.length || !timingSafeEqual(given, have)) throw new KnowledgeError('bad-token', 'this confirmation is not for that question')
          if (now().getTime() - Date.parse(r.updated_at) > CONFIRM_MS) throw new KnowledgeError('expired', 'the question was asked too long ago; ask again')
        }
        const live = one("SELECT * FROM voice_aliases WHERE pkey = ? AND status = 'confirmed'", r.pkey)
        if (live) {
          if (via === 'voice') throw new KnowledgeError('conflict', `the phrase already means something else (#${live.id}); settle it by hand`)
          run("UPDATE voice_aliases SET status = 'rejected', token = NULL, updated_at = ?, rev = rev + 1 WHERE id = ?", stamp(), live.id)
        }
        const at = stamp()
        run(
          "UPDATE voice_aliases SET status = 'confirmed', provenance = 'user-confirmed', confirmed_via = ?, token = NULL, confirmed_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ?",
          via === 'terminal' ? 'terminal' : 'voice', at, at, r.id,
        )
        return { ok: true, id: r.id, status: 'confirmed' }
      })
    },

    /**
     * What a heard phrase has been taught to mean, or a miss. Only a confirmed
     * record answers, and only for the whole phrase.
     */
    lookup(text) {
      let key
      try {
        key = keyOf(phrase(text, 'text'))
      } catch (err) {
        return { hit: false, reason: err.code ?? 'invalid' }
      }
      const r = one("SELECT * FROM voice_aliases WHERE pkey = ? AND status = 'confirmed'", key)
      if (!r) return { hit: false, reason: 'unknown' }
      return { hit: true, id: r.id, intent: r.intent, params: JSON.parse(r.params) }
    },

    /** Counts a use. Kept apart from lookup() so the answer is not held up by the disk. */
    touch(id) {
      run('UPDATE voice_aliases SET uses = uses + 1, last_used_at = ? WHERE id = ?', stamp(), id)
    },

    get: (id) => toAlias(need(id)),

    list({ status = null, limit = 50 } = {}) {
      if (status != null && !STATUSES.includes(status)) throw new KnowledgeError('bad-status', `unknown status "${status}"`)
      const n = Math.min(Math.max(1, Number(limit) || 50), 200)
      return all(`SELECT * FROM voice_aliases ${status ? 'WHERE status = ?' : ''} ORDER BY id DESC LIMIT ?`, ...(status ? [status] : []), n).map((r) => toAlias(r))
    },

    /** Out of every lookup, kept on record. */
    reject(id) {
      const r = need(id)
      run("UPDATE voice_aliases SET status = 'rejected', token = NULL, updated_at = ?, rev = rev + 1 WHERE id = ?", stamp(), r.id)
      return toAlias(need(id))
    },

    /**
     * A change of meaning by hand (the terminal's): the intent and its
     * parameters are checked again, as for a new one, and the status stays what
     * it was. A rejected record is not edited — it is out; propose it anew.
     * An open proposal loses its token: the question it asked is no longer the
     * one being answered.
     */
    edit(id, { intent, params, corrected } = {}) {
      return tx(() => {
        const r = need(id)
        if (r.status === 'rejected') throw new KnowledgeError('not-editable', `voice alias ${id} is rejected`)
        const meaning = checkIntent(intent ?? r.intent, params ?? JSON.parse(r.params))
        const fixed = corrected === undefined ? r.corrected : corrected ? phrase(corrected, 'corrected') : ''
        run(
          'UPDATE voice_aliases SET intent = ?, params = ?, corrected = ?, token = NULL, updated_at = ?, rev = rev + 1 WHERE id = ?',
          intent ?? r.intent, JSON.stringify(meaning), fixed, stamp(), r.id,
        )
        return toAlias(one('SELECT * FROM voice_aliases WHERE id = ?', r.id))
      })
    },

    /** Gone for good. */
    remove(id) {
      need(id)
      return run('DELETE FROM voice_aliases WHERE id = ?', id).changes > 0
    },

    stats() {
      const by = Object.fromEntries(all('SELECT status, COUNT(*) AS n FROM voice_aliases GROUP BY status').map((r) => [r.status, r.n]))
      return { candidate: by.candidate ?? 0, confirmed: by.confirmed ?? 0, rejected: by.rejected ?? 0 }
    },
  }
}

