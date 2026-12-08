/**
 * The knowledge base: what JARVIS has been told, kept on this machine.
 *
 * One SQLite file (node:sqlite, built into Node >= 22.5 — no native module to
 * build or install) with a full-text index. No vectors: the questions are short
 * and phrased by the same person, and an exact or keyword match that can be
 * explained beats a nearest-neighbour guess that cannot.
 *
 * This file stores and finds. It does NOT decide what may be answered
 * aloud — that is a separate, stricter question for the router (stage B).
 *
 * TRUST IS DERIVED, NEVER PASSED IN.
 * Callers say where a record came from (`provenance`); the store works out how
 * far it can be trusted. Only the user's own words — said with the intent to
 * save, or confirmed afterwards — make a record `verified`. Whatever Claude said
 * and whatever was lifted out of a conversation is `unverified` until the user
 * confirms it. There is no argument that sets `confidence` directly, so no
 * caller can promote a record by mistake.
 *
 * STORED TEXT IS DATA. It is never executed, never interpreted as a command and
 * never changes a setting. Text that looks like a credential is refused.
 */
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redact } from './computer.mjs'

/**
 * What a record is. The first five are the original ones; `rule` (a standing
 * instruction), `decision` (something settled) and `constraint` (a limit that
 * holds) came with schema 2 — the user's long-term memory lives here too.
 */
export const KINDS = ['fact', 'preference', 'qa', 'self', 'note', 'rule', 'decision', 'constraint']

/** A record belongs to one project. Dialog searches keep their existing shared fallback. */
const V2_PROJECTS = ['jarvis', 'yug-transfer', 'shared']
export const PROJECTS = [...V2_PROJECTS, 'tech', 'helpers']
export const DEFAULT_PROJECT = 'jarvis'

/** The ways a record leaves search: replaced by a newer answer, or retired as out of date. */
export const STATUSES = ['active', 'superseded', 'retired']

/**
 * Where a record came from. Everything but the first two is unverified.
 *   user-explicit   the user said it, meaning it to be remembered
 *   user-confirmed  something unverified that the user then confirmed
 *   model           Claude's answer
 *   extracted       lifted out of a conversation automatically
 *   web             read from a page or a search
 *   seed            shipped with JARVIS (what he can do, who he is)
 */
export const PROVENANCE = ['user-explicit', 'user-confirmed', 'model', 'extracted', 'web', 'seed']
const USER_PROVENANCE = new Set(['user-explicit', 'user-confirmed'])

export const LIMITS = { question: 500, answer: 4000, topic: 120, list: 200 }

export class KnowledgeError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'KnowledgeError'
    this.code = code
  }
}

/** The folder the database lives in: JARVIS_KB_DIR, else <project>/data. */
export function knowledgeDir(env = process.env) {
  const set = env.JARVIS_KB_DIR?.trim()
  if (set) return resolve(set)
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'data')
}

/**
 * Lower case, ё as е, no punctuation, single spaces. Two phrasings that differ
 * only in these are the same question. Deliberately nothing cleverer: anything
 * that changes the words changes the key.
 */
export function questionKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

function clean(value, max, field, { required = false } = {}) {
  const text = String(value ?? '').replace(CONTROL, '').replace(/\s+/g, ' ').trim()
  if (!text) {
    if (required) throw new KnowledgeError('empty', `${field} is empty`)
    return ''
  }
  if (text.length > max) throw new KnowledgeError('too-long', `${field} is longer than ${max} characters`)
  if (redact(text) !== text) throw new KnowledgeError('secret', `${field} looks like a credential and was not stored`)
  return text
}

export const SCHEMA_VERSION = 3

const inList = (values) => values.map((v) => `'${v}'`).join(',')

const KNOWLEDGE_TABLE = `
CREATE TABLE knowledge (
  id           INTEGER PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN (${inList(KINDS)})),
  project      TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT}' CHECK (project IN (${inList(PROJECTS)})),
  topic        TEXT NOT NULL DEFAULT '',
  question     TEXT NOT NULL DEFAULT '',
  qkey         TEXT NOT NULL DEFAULT '',
  answer       TEXT NOT NULL,
  provenance   TEXT NOT NULL,
  confidence   TEXT NOT NULL CHECK (confidence IN ('verified','unverified')),
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN (${inList(STATUSES)})),
  volatile     INTEGER NOT NULL DEFAULT 0,
  source       TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  confirmed_at TEXT,
  expires_at   TEXT,
  hits         INTEGER NOT NULL DEFAULT 0,
  review_after TEXT,
  retired_reason TEXT,
  related_id   INTEGER
);
CREATE INDEX knowledge_qkey ON knowledge (project, qkey) WHERE qkey <> '';
`

const KNOWLEDGE_TRIGGERS = `
CREATE TRIGGER knowledge_ai AFTER INSERT ON knowledge BEGIN
  INSERT INTO knowledge_fts (rowid, question, answer, topic) VALUES (new.id, new.question, new.answer, new.topic);
END;
CREATE TRIGGER knowledge_ad AFTER DELETE ON knowledge BEGIN
  INSERT INTO knowledge_fts (knowledge_fts, rowid, question, answer, topic) VALUES ('delete', old.id, old.question, old.answer, old.topic);
END;
-- Only when the indexed words change: a use-count or a confirmation must not re-index the text.
CREATE TRIGGER knowledge_au AFTER UPDATE OF question, answer, topic ON knowledge BEGIN
  INSERT INTO knowledge_fts (knowledge_fts, rowid, question, answer, topic) VALUES ('delete', old.id, old.question, old.answer, old.topic);
  INSERT INTO knowledge_fts (rowid, question, answer, topic) VALUES (new.id, new.question, new.answer, new.topic);
END;
`

const KNOWLEDGE_FTS = `
CREATE VIRTUAL TABLE knowledge_fts USING fts5(
  question, answer, topic,
  content='knowledge', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);
`

/** A full-text index kept in step with `table` by triggers, the way knowledge_fts is. */
function ftsFor(table, cols) {
  const list = cols.join(', ')
  const nw = cols.map((c) => `new.${c}`).join(', ')
  const od = cols.map((c) => `old.${c}`).join(', ')
  return `
CREATE VIRTUAL TABLE ${table}_fts USING fts5(${list}, content='${table}', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER ${table}_ai AFTER INSERT ON ${table} BEGIN
  INSERT INTO ${table}_fts (rowid, ${list}) VALUES (new.id, ${nw});
END;
CREATE TRIGGER ${table}_ad AFTER DELETE ON ${table} BEGIN
  INSERT INTO ${table}_fts (${table}_fts, rowid, ${list}) VALUES ('delete', old.id, ${od});
END;
CREATE TRIGGER ${table}_au AFTER UPDATE OF ${list} ON ${table} BEGIN
  INSERT INTO ${table}_fts (${table}_fts, rowid, ${list}) VALUES ('delete', old.id, ${od});
  INSERT INTO ${table}_fts (rowid, ${list}) VALUES (new.id, ${nw});
END;
`
}

/**
 * Schema 2: working memory, episodes, skills and lessons, next to the
 * knowledge in the same file — see memory.mjs for what each one is for.
 */
const MEMORY_TABLES = `
CREATE TABLE tasks (
  id          INTEGER PRIMARY KEY,
  project     TEXT NOT NULL CHECK (project IN (${inList(PROJECTS)})),
  goal        TEXT NOT NULL,
  stage       TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','interrupted','failed','done','cleared')),
  state       TEXT NOT NULL DEFAULT '{}',
  last_error  TEXT,
  result      TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  closed_at   TEXT
);
CREATE INDEX tasks_open ON tasks (project, status, updated_at);

CREATE TABLE episodes (
  id          INTEGER PRIMARY KEY,
  project     TEXT NOT NULL CHECK (project IN (${inList(PROJECTS)})),
  task_id     INTEGER,
  kind        TEXT NOT NULL CHECK (kind IN ('request','context','action','result','error','fix','feedback','status')),
  summary     TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  signature   TEXT NOT NULL DEFAULT '',
  outcome     TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX episodes_task ON episodes (task_id, id);
CREATE INDEX episodes_sig ON episodes (project, kind, signature, created_at);
${ftsFor('episodes', ['summary', 'detail'])}

CREATE TABLE skills (
  id            INTEGER PRIMARY KEY,
  project       TEXT NOT NULL CHECK (project IN (${inList(PROJECTS)})),
  name          TEXT NOT NULL,
  nkey          TEXT NOT NULL,
  applies_when  TEXT NOT NULL,
  steps         TEXT NOT NULL,
  expected      TEXT NOT NULL DEFAULT '',
  limits        TEXT NOT NULL DEFAULT '',
  checks        TEXT NOT NULL DEFAULT '',
  changes_world INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL CHECK (status IN ('hypothesis','verified','retired')),
  provenance    TEXT NOT NULL,
  lesson_id     INTEGER,
  uses          INTEGER NOT NULL DEFAULT 0,
  successes     INTEGER NOT NULL DEFAULT 0,
  failures      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  verified_at   TEXT
);
CREATE UNIQUE INDEX skills_name ON skills (project, nkey) WHERE status <> 'retired';
${ftsFor('skills', ['name', 'applies_when', 'steps'])}

CREATE TABLE lessons (
  id              INTEGER PRIMARY KEY,
  project         TEXT NOT NULL CHECK (project IN (${inList(PROJECTS)})),
  signature       TEXT NOT NULL,
  problem         TEXT NOT NULL,
  conditions      TEXT NOT NULL DEFAULT '',
  cause           TEXT NOT NULL DEFAULT '',
  cause_status    TEXT NOT NULL DEFAULT 'unknown' CHECK (cause_status IN ('unknown','hypothesis','confirmed')),
  fix             TEXT NOT NULL DEFAULT '',
  fix_status      TEXT NOT NULL DEFAULT 'none' CHECK (fix_status IN ('none','hypothesis','verified')),
  verification    TEXT NOT NULL DEFAULT '',
  regression_test TEXT NOT NULL DEFAULT '',
  occurrences     INTEGER NOT NULL DEFAULT 1,
  skill_id        INTEGER,
  first_seen      TEXT NOT NULL,
  last_seen       TEXT NOT NULL,
  fixed_at        TEXT,
  updated_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX lessons_sig ON lessons (project, signature);
${ftsFor('lessons', ['problem', 'conditions', 'cause', 'fix'])}

-- Voice aliases (voiceAlias.mjs): a phrase as it was heard → an intent of the page's own catalogue.
-- DATA ONLY: the phrase is never run, and the intent is checked in code against the list the page
-- knows (no CHECK on it here: a new intent must not need this table rebuilt).
CREATE TABLE voice_aliases (
  id            INTEGER PRIMARY KEY,
  contract      INTEGER NOT NULL DEFAULT 1,
  rev           INTEGER NOT NULL DEFAULT 1,
  project       TEXT NOT NULL DEFAULT 'shared' CHECK (project IN (${inList(PROJECTS)})),
  heard         TEXT NOT NULL,
  corrected     TEXT NOT NULL DEFAULT '',
  pkey          TEXT NOT NULL,
  intent        TEXT NOT NULL CHECK (length(intent) BETWEEN 1 AND 40),
  params        TEXT NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','confirmed','rejected')),
  provenance    TEXT NOT NULL,
  confirmed_via TEXT CHECK (confirmed_via IN ('voice','terminal')),
  token         TEXT,
  related_id    INTEGER,
  uses          INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  confirmed_at  TEXT,
  last_used_at  TEXT
);
-- One live meaning for a phrase: a second confirmed one cannot exist beside it.
CREATE UNIQUE INDEX voice_aliases_live ON voice_aliases (pkey) WHERE status = 'confirmed';
CREATE INDEX voice_aliases_pkey ON voice_aliases (pkey, status);
`

// The API keeps submit metadata beside the record so it follows its lifetime.
const API_SCHEMA = `
ALTER TABLE knowledge ADD COLUMN evidence TEXT NOT NULL DEFAULT '';
ALTER TABLE knowledge ADD COLUMN task_ref TEXT NOT NULL DEFAULT '';
ALTER TABLE skills ADD COLUMN source TEXT NOT NULL DEFAULT '';
ALTER TABLE skills ADD COLUMN evidence TEXT NOT NULL DEFAULT '';
ALTER TABLE skills ADD COLUMN task_ref TEXT NOT NULL DEFAULT '';
ALTER TABLE lessons ADD COLUMN source TEXT NOT NULL DEFAULT '';
ALTER TABLE lessons ADD COLUMN evidence TEXT NOT NULL DEFAULT '';
ALTER TABLE lessons ADD COLUMN task_ref TEXT NOT NULL DEFAULT '';
ALTER TABLE lessons ADD COLUMN provenance TEXT NOT NULL DEFAULT '';
ALTER TABLE lessons ADD COLUMN retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1));

CREATE TABLE memory_submission_keys (
  principal TEXT NOT NULL,
  key_hash  TEXT NOT NULL,
  project   TEXT NOT NULL,
  target    TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  PRIMARY KEY (principal, key_hash)
);
CREATE TABLE memory_audit (
  id        INTEGER PRIMARY KEY,
  at        TEXT NOT NULL,
  principal TEXT NOT NULL,
  via       TEXT NOT NULL DEFAULT '',
  action    TEXT NOT NULL CHECK (action IN ('search','submit','review','candidates','denied','rejected')),
  project   TEXT NOT NULL,
  target    TEXT NOT NULL CHECK (target IN ('knowledge','lesson','skill','')),
  target_id INTEGER,
  outcome   TEXT NOT NULL,
  detail    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX memory_audit_at ON memory_audit (at);
CREATE INDEX memory_audit_principal_at ON memory_audit (principal, at);
CREATE TRIGGER memory_audit_no_update BEFORE UPDATE ON memory_audit BEGIN
  SELECT RAISE(ABORT, 'memory audit is append-only');
END;
CREATE TRIGGER memory_audit_no_delete BEFORE DELETE ON memory_audit BEGIN
  SELECT RAISE(ABORT, 'memory audit is append-only');
END;
`

const SCHEMA = KNOWLEDGE_TABLE + KNOWLEDGE_FTS + KNOWLEDGE_TRIGGERS + MEMORY_TABLES + API_SCHEMA

/** The columns schema 1 had, in the order they are copied over. */
const V1_COLUMNS =
  'id, kind, topic, question, qkey, answer, provenance, confidence, status, volatile, source, created_at, updated_at, confirmed_at, expires_at, hits'

/**
 * Schema 1 to 2, inside the migration transaction.
 *
 * SQLite cannot widen a CHECK, so the knowledge table is rebuilt with the same
 * ids (the full-text index refers to rows by id) and every v1 record is given
 * to JARVIS, which is whose it was — v1 had no other project. The index is then
 * rebuilt from the table so the two cannot disagree.
 */
function migrateV1toV2(db) {
  const records = db.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n
  db.exec(`
    DROP TRIGGER knowledge_ai; DROP TRIGGER knowledge_ad; DROP TRIGGER knowledge_au;
    ALTER TABLE knowledge RENAME TO knowledge_v1;
    DROP INDEX knowledge_qkey;
  `)
  db.exec(KNOWLEDGE_TABLE.replace(inList(PROJECTS), inList(V2_PROJECTS)))
  db.exec(`INSERT INTO knowledge (${V1_COLUMNS}, project) SELECT ${V1_COLUMNS}, '${DEFAULT_PROJECT}' FROM knowledge_v1`)
  db.exec('DROP TABLE knowledge_v1')
  db.exec(KNOWLEDGE_TRIGGERS)
  db.exec("INSERT INTO knowledge_fts (knowledge_fts) VALUES ('rebuild')")
  db.exec(MEMORY_TABLES.replaceAll(inList(PROJECTS), inList(V2_PROJECTS)))
  // Checked before COMMIT, so a migration that lost or garbled anything never lands.
  const after = db.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n
  if (after !== records) throw new Error(`${after} of ${records} records copied`)
  db.exec("INSERT INTO knowledge_fts (knowledge_fts) VALUES ('integrity-check')")
  const ok = db.prepare('PRAGMA integrity_check').get().integrity_check
  if (ok !== 'ok') throw new Error(`integrity check: ${ok}`)
  db.exec('PRAGMA user_version = 2')
}

/** Widen just the project CHECKs. The FTS tables still point to the same names and rowids. */
function migrateV2toV3(db) {
  const oldProjects = inList(V2_PROJECTS)
  const objects = db.prepare('SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type = ? AND sql IS NOT NULL')
  for (const table of ['knowledge', 'tasks', 'episodes', 'skills', 'lessons', 'voice_aliases']) {
    const { sql } = objects.get(table, 'table')
    const projectCheck = `project IN (${oldProjects})`
    if (!sql.includes(projectCheck)) throw new Error(`unexpected project CHECK on ${table}`)
    const indexes = objects.all(table, 'index')
    const triggers = objects.all(table, 'trigger')
    const before = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
    db.exec(sql.replace(`CREATE TABLE ${table}`, `CREATE TABLE ${table}_v3`)
      .replace(projectCheck, `project IN (${inList(PROJECTS)})`))
    db.exec(`
      INSERT INTO ${table}_v3 SELECT * FROM ${table};
      DROP TABLE ${table};
      ALTER TABLE ${table}_v3 RENAME TO ${table};
    `)
    const after = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
    if (after !== before) throw new Error(`${table}: ${after} of ${before} records copied`)
    for (const object of [...indexes, ...triggers]) db.exec(object.sql)
  }
  for (const table of ['knowledge', 'episodes', 'skills', 'lessons']) {
    db.exec(`INSERT INTO ${table}_fts (${table}_fts, rank) VALUES ('integrity-check', 1)`)
  }
  db.exec(API_SCHEMA)
  db.exec('PRAGMA user_version = 3')
}

/**
 * A complete, checked copy of the database before its schema is changed.
 *
 * VACUUM INTO writes a consistent snapshot even with the WAL in use (copying
 * the file would not be). The copy is then opened on its own and must pass an
 * integrity check and hold as many records as the original; otherwise the
 * migration does not run. The file is private from the first byte.
 */
export function backupBeforeMigration(db, file, at) {
  const version = db.prepare('PRAGMA user_version').get().user_version
  const path = `${file}.v${version}-${at.replace(/[:.]/g, '-')}.bak`
  if (existsSync(path)) throw new KnowledgeError('backup-failed', `${path} already exists`)
  closeSync(openSync(path, 'w', PRIVATE_FILE))
  try {
    db.prepare('VACUUM INTO ?').run(path)
    const copy = new DatabaseSync(path, { readOnly: true })
    try {
      const ok = copy.prepare('PRAGMA integrity_check').get().integrity_check
      const n = copy.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n
      const want = db.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n
      if (ok !== 'ok' || n !== want) throw new Error(`copy check failed (integrity ${ok}, ${n} of ${want} records)`)
    } finally {
      copy.close()
    }
  } catch (err) {
    throw new KnowledgeError('backup-failed', `no verified backup, schema left as it was: ${err.message}`)
  }
  return path
}

/** Open a file for a maintenance step: no schema work, just the connection. */
function rawOpen(file, { readOnly = false } = {}) {
  const db = new DatabaseSync(file, { readOnly })
  db.exec('PRAGMA busy_timeout = 3000')
  return db
}

const check = (db) => {
  const ok = db.prepare('PRAGMA integrity_check').get().integrity_check
  const version = db.prepare('PRAGMA user_version').get().user_version
  const hasTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge'").get())
  const records = hasTable ? db.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n : null
  return { ok, version, records }
}

/**
 * Migrate the knowledge base in `dir` to the current schema — the ONLY way a
 * schema changes. The bridge and the CLIs never call it on their own; a person
 * runs it (scripts/memory.mjs migrate), with the bridge stopped.
 *
 * In order: the file must exist (nothing is created), be schema 1 or 2 and pass an
 * integrity check; a backup is written and checked on its own; the migration
 * runs in one transaction that checks the record count, the index and the
 * integrity before it commits. Any failure leaves the file as it was.
 * Running it again on a current file does nothing and says so.
 *
 * @returns {{ status: 'migrated' | 'already', from: number, to: number, records: number, backup: string | null }}
 */
export function migrateKnowledge({ dir = knowledgeDir(), now = () => new Date() } = {}) {
  const file = join(dir, 'knowledge.db')
  if (!existsSync(file)) throw new KnowledgeError('not-found', `${file} does not exist; nothing to migrate`)
  const db = rawOpen(file)
  try {
    const before = check(db)
    if (before.version === SCHEMA_VERSION) return { status: 'already', from: before.version, to: before.version, records: before.records, backup: null }
    if (before.version > SCHEMA_VERSION) throw new KnowledgeError('newer-schema', `knowledge.db is schema ${before.version}; this JARVIS knows ${SCHEMA_VERSION}`)
    if (![1, 2].includes(before.version) || before.records === null) throw new KnowledgeError('not-knowledge', `${file} is not a JARVIS knowledge base (schema ${before.version})`)
    if (before.ok !== 'ok') throw new KnowledgeError('damaged', `integrity check failed before migrating: ${before.ok}`)
    const backup = backupBeforeMigration(db, file, now().toISOString())
    db.exec('BEGIN IMMEDIATE')
    let after
    try {
      if (before.version === 1) migrateV1toV2(db)
      migrateV2toV3(db)
      after = check(db)
      if (after.ok !== 'ok') throw new Error(`integrity check: ${after.ok}`)
      db.exec('COMMIT')
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw new KnowledgeError('migration-failed', `schema ${before.version} → ${SCHEMA_VERSION} failed and was rolled back: ${err.message}`)
    }
    restrictFiles(file)
    return { status: 'migrated', from: before.version, to: after.version, records: after.records, backup }
  } finally {
    db.close()
  }
}

/**
 * A consistent copy of the live knowledge base, taken with SQLite's online
 * backup (the API behind the sqlite3 shell's `.backup`): what is still in the
 * -wal is in the copy, and the bridge may keep running while it is taken —
 * copying knowledge.db alone would miss the WAL. Nothing is written to the
 * source. The copy must not exist yet (nothing is overwritten); it is private
 * from the first byte, then opened on its own and must pass an integrity check
 * with the same schema and the same record counts as the source had.
 *
 * @returns {Promise<{ file: string, version: number, records: number, episodes: number | null }>}
 */
export async function backupKnowledge({ dir = knowledgeDir(), to } = {}) {
  const file = join(dir, 'knowledge.db')
  if (!existsSync(file)) throw new KnowledgeError('not-found', `${file} does not exist`)
  if (!to) throw new KnowledgeError('empty', 'where to put the backup is not given')
  if (existsSync(to)) throw new KnowledgeError('backup-failed', `${to} already exists; nothing is overwritten`)
  const count = (db) => {
    const c = check(db)
    const hasEpisodes = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'episodes'").get())
    return { ...c, episodes: hasEpisodes ? db.prepare('SELECT COUNT(*) AS n FROM episodes').get().n : null }
  }
  const src = rawOpen(file, { readOnly: true })
  let want
  try {
    want = count(src)
    if (want.ok !== 'ok' || want.records === null) throw new KnowledgeError('damaged', `the source failed its check (integrity ${want.ok})`)
    closeSync(openSync(to, 'wx', PRIVATE_FILE))
    await sqliteBackup(src, to)
  } finally {
    src.close()
  }
  const copy = rawOpen(to, { readOnly: true })
  try {
    const got = count(copy)
    if (got.ok !== 'ok' || got.version !== want.version || got.records !== want.records || got.episodes !== want.episodes) {
      throw new KnowledgeError('backup-failed', `the copy does not match (integrity ${got.ok}, schema ${got.version}/${want.version}, records ${got.records}/${want.records}, episodes ${got.episodes}/${want.episodes})`)
    }
    restrictFiles(to)
    return { file: to, version: got.version, records: got.records, episodes: got.episodes }
  } finally {
    copy.close()
  }
}

/**
 * Put a backup back as the knowledge base in `dir` — the way back after a
 * migration, for running code that only understands the older schema.
 *
 * The backup must pass an integrity check first. The current file is not
 * deleted: it is checkpointed (so its WAL is empty) and renamed, with its
 * -wal and -shm, to knowledge.db.replaced-<time>. The backup is then copied
 * into place and checked again. Whatever was written to the current file
 * after the backup was taken is in the renamed file, not in the restored one.
 * Run with the bridge stopped.
 *
 * @returns {{ restored: string, version: number, records: number, replaced: string | null }}
 */
export function restoreKnowledge({ dir = knowledgeDir(), backup, now = () => new Date() } = {}) {
  if (!backup || !existsSync(backup)) throw new KnowledgeError('not-found', `backup ${backup} does not exist`)
  const file = join(dir, 'knowledge.db')
  const src = rawOpen(backup, { readOnly: true })
  let want
  try {
    want = check(src)
    if (want.ok !== 'ok' || want.records === null) throw new KnowledgeError('damaged', `the backup failed its check (integrity ${want.ok})`)
    if (want.version > SCHEMA_VERSION) throw new KnowledgeError('newer-schema', `the backup is schema ${want.version}`)
  } catch (err) {
    src.close()
    throw err
  }
  let replaced = null
  try {
    if (existsSync(file)) {
      const cur = rawOpen(file)
      try {
        cur.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } finally {
        cur.close()
      }
      replaced = `${file}.replaced-${now().toISOString().replace(/[:.]/g, '-')}`
      for (const suffix of SIDE_FILES) if (existsSync(file + suffix)) renameSync(file + suffix, replaced + suffix)
    }
    closeSync(openSync(file, 'w', PRIVATE_FILE))
    src.prepare('VACUUM INTO ?').run(file)
  } finally {
    src.close()
  }
  const db = rawOpen(file, { readOnly: true })
  try {
    const got = check(db)
    if (got.ok !== 'ok' || got.records !== want.records || got.version !== want.version) {
      throw new KnowledgeError('restore-failed', `the restored file does not match the backup (integrity ${got.ok}, ${got.records} of ${want.records} records); the previous file is ${replaced}`)
    }
    restrictFiles(file)
    return { restored: file, version: got.version, records: got.records, replaced }
  } finally {
    db.close()
  }
}

/** Where the raw connection is kept for memory.mjs, out of reach of ordinary callers. */
export const DB = Symbol('knowledge.db')

const toEntry = (row) =>
  row ? {
    id: row.id,
    kind: row.kind,
    project: row.project ?? DEFAULT_PROJECT,
    topic: row.topic,
    question: row.question,
    answer: row.answer,
    provenance: row.provenance,
    confidence: row.confidence,
    verified: row.confidence === 'verified',
    status: row.status,
    volatile: Boolean(row.volatile),
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    confirmedAt: row.confirmed_at,
    expiresAt: row.expires_at,
    hits: row.hits,
    reviewAfter: row.review_after ?? null,
    retiredReason: row.retired_reason ?? null,
    relatedId: row.related_id ?? null,
  } : null

/** Which projects a search for `project` may see: its own and the shared ones. Null is every project (the admin's view). */
function scopeOf(project) {
  if (project == null) return null
  if (!PROJECTS.includes(project)) throw new KnowledgeError('bad-project', `unknown project "${project}"`)
  return project === 'shared' ? ['shared'] : [project, 'shared']
}

/**
 * "project IN (…)" for a scope, as SQL and its parameters; nothing for every
 * project. A schema-1 file has no project column and every record in it is
 * JARVIS's, so there a scope that includes JARVIS sees everything and any
 * other sees nothing.
 */
function scopeSql(scope, column = 'project', legacy = false) {
  if (legacy) return !scope || scope.includes(DEFAULT_PROJECT) ? { sql: '', params: [] } : { sql: ' AND 0', params: [] }
  return scope ? { sql: ` AND ${column} IN (${scope.map(() => '?').join(',')})`, params: scope } : { sql: '', params: [] }
}

/** The kinds a schema-1 file accepts. */
const V1_KINDS = KINDS.slice(0, 5)

const needsMigration = (what) =>
  new KnowledgeError('needs-migration', `${what} needs knowledge.db schema 2 or later; this file is schema 1 — migrate it explicitly: node scripts/memory.mjs migrate`)

/**
 * Words to a safe FTS5 query: every token quoted (so operators typed or spoken
 * are just words), tokens of three or more letters matched as prefixes — there
 * is no stemmer, and "кофе" should find "кофейный". Returns null when nothing
 * searchable is left.
 */
export function ftsQuery(text, mode = 'all') {
  const tokens = questionKey(text).split(' ').filter(Boolean).slice(0, 12)
  if (!tokens.length) return null
  const terms = tokens.map((t) => `"${t.replace(/"/g, '')}"${t.length >= 3 ? '*' : ''}`)
  return terms.join(mode === 'any' ? ' OR ' : ' AND ')
}

const POSIX = process.platform !== 'win32'
const PRIVATE_FILE = 0o600
const PRIVATE_DIR = 0o700
const SIDE_FILES = ['', '-wal', '-shm']

/**
 * Make the database and its two companions readable by this user alone.
 *
 * SQLite gives `-wal` and `-shm` the mode the main file has WHEN IT CREATES
 * them, so a main file made with the default 0644 hands out two 0644 files,
 * and a chmod afterwards fixes only the one it names. The main file is
 * therefore created private before SQLite first opens it (see openKnowledge),
 * which makes every later WAL and SHM — including those recreated after a
 * restart — private from birth. This pass covers files left loose by an
 * earlier version. Changing a file's mode does not disturb connections that
 * already have it open.
 *
 * Returns the paths it could not restrict; it reports them and carries on — a
 * knowledge base that opens with a loose file is better than none, and the
 * folder's own 0700 still stands in front of it.
 */
export function restrictFiles(file) {
  const failed = []
  if (!POSIX) return failed
  for (const suffix of SIDE_FILES) {
    const path = file + suffix
    if (!existsSync(path)) continue
    try {
      if (statSync(path).mode & 0o077) chmodSync(path, PRIVATE_FILE)
    } catch (err) {
      failed.push(path)
      console.warn(`[knowledge] could not restrict ${path}: ${err.message}`)
    }
  }
  return failed
}

/**
 * Open (creating if needed) the database in `dir`.
 * @param {object} [o]
 * @param {string} [o.dir]   folder for knowledge.db; ':memory:' keeps it in RAM
 * @param {() => Date} [o.now]
 */
export function openKnowledge({ dir = knowledgeDir(), now = () => new Date() } = {}) {
  const inMemory = dir === ':memory:'
  let file = ':memory:'
  if (!inMemory) {
    // Returns the first folder it had to create, or undefined if it was already there.
    const made = mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR })
    if (POSIX) {
      if (made !== undefined) chmodSync(dir, PRIVATE_DIR)
      else if (statSync(dir).mode & 0o077) {
        // Not ours to change — it may be a folder the user chose and shares. The files inside are private regardless.
        console.warn(`[knowledge] ${dir} is open to other users; the database files inside are private, but consider chmod 700`)
      }
    }
    file = join(dir, 'knowledge.db')
    // Private from the first byte, whatever the umask: the -wal and -shm inherit this.
    if (POSIX) closeSync(openSync(file, 'a', PRIVATE_FILE))
  }
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout = 3000')
  // A deleted record is overwritten with zeros, not just unlinked: "forget this" must mean it.
  db.exec('PRAGMA secure_delete = ON')
  // WAL with NORMAL syncing is SQLite's recommended pairing: a crash can lose the last
  // moments of writes, never corrupt the file — and it spares every write a full fsync.
  if (!inMemory) db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL')

  const version = db.prepare('PRAGMA user_version').get().user_version
  /**
   * A schema-1 file is opened as it is, in compatibility mode: everything
   * schema 1 could do works, the schema is not touched, and what needs
   * schema 2 refuses with `needs-migration`. Migrating is a separate,
   * explicit step (migrateKnowledge) — opening never changes the schema.
   */
  const legacy = version === 1
  if (version === 0) {
    db.exec(SCHEMA)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  } else if (version > SCHEMA_VERSION) {
    db.close()
    throw new KnowledgeError('newer-schema', `knowledge.db is schema ${version}; this JARVIS knows ${SCHEMA_VERSION}`)
  }
  if (!inMemory) restrictFiles(file)

  const stamp = () => now().toISOString()
  const q = {
    byId: db.prepare('SELECT * FROM knowledge WHERE id = ?'),
  }
  const byKey = (key, scope) => {
    const s = scopeSql(scope, 'project', legacy)
    return db.prepare(`SELECT * FROM knowledge WHERE qkey = ? AND qkey <> '' AND status = 'active'${s.sql} ORDER BY id`).all(key, ...s.params)
  }

  const need = (id) => {
    const row = q.byId.get(id)
    if (!row) throw new KnowledgeError('not-found', `no knowledge record ${id}`)
    return row
  }

  const rivalsOf = (id) => {
    const row = need(id)
    if (row.status !== 'active') return []
    const project = row.project ?? DEFAULT_PROJECT
    const rival = (r) => r && r.id !== row.id && r.status === 'active' && r.confidence === 'verified' && r.answer !== row.answer && (r.project ?? DEFAULT_PROJECT) === project
    const out = row.qkey ? byKey(row.qkey, [project]).filter(rival) : []
    const related = row.related_id ? q.byId.get(row.related_id) : null
    if (rival(related) && !out.some((r) => r.id === related.id)) out.push(related)
    return out
  }

  const confidenceFor = (provenance) => (USER_PROVENANCE.has(provenance) ? 'verified' : 'unverified')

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

  return {
    /**
     * Save a record. The same question with the same answer is not stored
     * twice: the existing record is refreshed, and upgraded if the new
     * provenance is the user's. A user's own different answer to a question
     * already answered supersedes the old ones (they stay out of search).
     */
    add({
      kind = 'fact', project = DEFAULT_PROJECT, topic = '', question = '', answer, provenance, source = '',
      volatile = false, expiresAt = null, reviewAfter = null, relatedId = null, trackCandidate = false,
    }) {
      if (!KINDS.includes(kind)) throw new KnowledgeError('bad-kind', `unknown kind "${kind}"`)
      if (!PROJECTS.includes(project)) throw new KnowledgeError('bad-project', `unknown project "${project}"`)
      if (!PROVENANCE.includes(provenance)) throw new KnowledgeError('bad-provenance', `unknown provenance "${provenance}"`)
      if (legacy) {
        if (!V1_KINDS.includes(kind)) throw needsMigration(`kind "${kind}"`)
        if (project !== DEFAULT_PROJECT) throw needsMigration(`project "${project}"`)
        if (reviewAfter !== null || relatedId !== null) throw needsMigration('a review date or a related record')
      }
      const a = clean(answer, LIMITS.answer, 'answer', { required: true })
      const qs = clean(question, LIMITS.question, 'question')
      const tp = clean(topic, LIMITS.topic, 'topic')
      const src = clean(source, LIMITS.topic, 'source')
      const key = questionKey(qs)
      const at = stamp()
      const confidence = confidenceFor(provenance)

      return tx(() => {
        // Duplicates and supersession are looked for in this record's own project only.
        if (key || trackCandidate) {
          const peers = key ? byKey(key, [project]) : db.prepare(
            "SELECT * FROM knowledge WHERE project = ? AND qkey = '' AND topic = ? AND status = 'active' ORDER BY id",
          ).all(project, tp)
          const same = peers.find((r) => r.answer === a)
          if (same) {
            if (trackCandidate) return { ...toEntry(same), duplicate: true }
            const upgrade = confidence === 'verified' && same.confidence !== 'verified'
            db.prepare(
              `UPDATE knowledge SET updated_at = ?, provenance = CASE WHEN ? THEN ? ELSE provenance END,
                 confidence = CASE WHEN ? THEN 'verified' ELSE confidence END,
                 confirmed_at = CASE WHEN ? THEN ? ELSE confirmed_at END WHERE id = ?`,
            ).run(at, upgrade ? 1 : 0, provenance, upgrade ? 1 : 0, upgrade ? 1 : 0, at, same.id)
            return toEntry(q.byId.get(same.id))
          }
          if (key && trackCandidate && relatedId === null) {
            relatedId = peers.find((r) => r.confidence === 'verified')?.id ?? null
          }
          if (confidence === 'verified') {
            if (legacy) db.prepare("UPDATE knowledge SET status = 'superseded', updated_at = ? WHERE qkey = ? AND status = 'active'").run(at, key)
            else db.prepare("UPDATE knowledge SET status = 'superseded', updated_at = ? WHERE qkey = ? AND project = ? AND status = 'active'").run(at, key, project)
          }
        }
        if (legacy) {
          const info = db
            .prepare(
              `INSERT INTO knowledge (kind, topic, question, qkey, answer, provenance, confidence, volatile, source, created_at, updated_at, confirmed_at, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(kind, tp, qs, key, a, provenance, confidence, volatile ? 1 : 0, src, at, at, confidence === 'verified' ? at : null, expiresAt)
          return toEntry(q.byId.get(Number(info.lastInsertRowid)))
        }
        const info = db
          .prepare(
            `INSERT INTO knowledge (kind, project, topic, question, qkey, answer, provenance, confidence, volatile, source, created_at, updated_at,
               confirmed_at, expires_at, review_after, related_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            kind, project, tp, qs, key, a, provenance, confidence, volatile ? 1 : 0, src, at, at,
            confidence === 'verified' ? at : null, expiresAt, reviewAfter, relatedId,
          )
        return toEntry(q.byId.get(Number(info.lastInsertRowid)))
      })
    },

    get(id) {
      return toEntry(q.byId.get(id))
    },

    /**
     * Edit a record. `provenance` says who is editing. When the user edits, the
     * record stays (or becomes) verified. When anyone else changes the words of
     * a verified record, it drops to unverified: the user vouched for the old
     * words, not these. As with confirm(), the user's value replaces an old confirmed one (superseded).
     */
    update(id, { question, answer, topic, kind, volatile, expiresAt, provenance = 'user-explicit' }) {
      if (!PROVENANCE.includes(provenance)) throw new KnowledgeError('bad-provenance', `unknown provenance "${provenance}"`)
      return tx(() => {
        const row = need(id)
        const next = {
          question: question === undefined ? row.question : clean(question, LIMITS.question, 'question'),
          answer: answer === undefined ? row.answer : clean(answer, LIMITS.answer, 'answer', { required: true }),
          topic: topic === undefined ? row.topic : clean(topic, LIMITS.topic, 'topic'),
          kind: kind === undefined ? row.kind : kind,
        }
        if (!KINDS.includes(next.kind)) throw new KnowledgeError('bad-kind', `unknown kind "${next.kind}"`)
        if (legacy && !V1_KINDS.includes(next.kind)) throw needsMigration(`kind "${next.kind}"`)
        const changed = next.question !== row.question || next.answer !== row.answer
        const byUser = USER_PROVENANCE.has(provenance)
        let confidence = row.confidence
        let confirmedAt = row.confirmed_at
        if (byUser) {
          confidence = 'verified'
          confirmedAt = stamp()
        } else if (changed) {
          confidence = 'unverified'
          confirmedAt = null
        }
        db.prepare(
          `UPDATE knowledge SET question = ?, qkey = ?, answer = ?, topic = ?, kind = ?, provenance = ?, confidence = ?,
             confirmed_at = ?, volatile = ?, expires_at = ?, updated_at = ? WHERE id = ?`,
        ).run(
          next.question,
          questionKey(next.question),
          next.answer,
          next.topic,
          next.kind,
          changed || byUser ? provenance : row.provenance,
          confidence,
          confirmedAt,
          volatile === undefined ? row.volatile : volatile ? 1 : 0,
          expiresAt === undefined ? row.expires_at : expiresAt,
          stamp(),
          id,
        )
        // The user's edit confirms it (above), and a confirmed value replaces the old confirmed one as confirm() does.
        const old = byUser ? rivalsOf(id) : []
        for (const r of old) db.prepare("UPDATE knowledge SET status = 'superseded', updated_at = ? WHERE id = ? AND status = 'active'").run(stamp(), r.id)
        return { ...toEntry(q.byId.get(id)), superseded: old.map((r) => r.id) }
      })
    },

    /**
     * The confirmed records a confirmation of `id` would replace (the owner's policy of 2026-10-25): in its own
     * project only, active, confirmed, with another answer — to the same question, or, for a record with no
     * question, the one it was saved against (relatedId, learn.mjs). Reads only; empty for a record not active.
     */
    rivals(id) {
      return rivalsOf(id).map(toEntry)
    },

    /**
     * The user vouches for a record as it stands. The only way up for an unverified one.
     * A new value confirmed over an old confirmed one replaces it (rivals): the old one is superseded — kept on
     * record, out of every search — so one fact never has two confirmed live values. Nothing else is touched:
     * not another question, another object or another project, and not a candidate still waiting.
     * The ids replaced are returned as `superseded`.
     */
    confirm(id) {
      return tx(() => {
        need(id)
        const old = rivalsOf(id)
        const at = stamp()
        db.prepare(
          "UPDATE knowledge SET confidence = 'verified', provenance = 'user-confirmed', confirmed_at = ?, updated_at = ? WHERE id = ?",
        ).run(at, at, id)
        for (const r of old) db.prepare("UPDATE knowledge SET status = 'superseded', updated_at = ? WHERE id = ? AND status = 'active'").run(at, r.id)
        return { ...toEntry(q.byId.get(id)), superseded: old.map((r) => r.id) }
      })
    },

    /** Delete for good — the record and its index entries. Returns whether anything was there. */
    remove(id) {
      const info = db.prepare('DELETE FROM knowledge WHERE id = ?').run(id)
      return info.changes > 0
    },

    /**
     * Active records whose question reads the same once normalised. More than
     * one distinct answer is a conflict. With `project`, only that project's
     * records and the shared ones.
     */
    findExact(question, { project = null } = {}) {
      const key = questionKey(question)
      return key ? byKey(key, scopeOf(project)).map(toEntry) : []
    },

    /**
     * Keyword search over question, answer and topic, best match first. Finds;
     * does not judge. `verified` is on every result for the caller to use.
     * `match` is a ready FTS5 query (from ftsQuery or recall.mjs) instead of text.
     */
    search(text, { limit = 10, kind = null, verifiedOnly = false, mode = 'all', project = null, match = null } = {}) {
      const query = match ?? ftsQuery(text, mode)
      if (!query) return []
      const s = scopeSql(scopeOf(project), 'k.project', legacy)
      const rows = db
        .prepare(
          `SELECT k.*, bm25(knowledge_fts) AS rank FROM knowledge_fts
             JOIN knowledge k ON k.id = knowledge_fts.rowid
            WHERE knowledge_fts MATCH ? AND k.status = 'active'
              AND (? IS NULL OR k.kind = ?) AND (? = 0 OR k.confidence = 'verified')${s.sql}
            ORDER BY rank LIMIT ?`,
        )
        .all(query, kind, kind, verifiedOnly ? 1 : 0, ...s.params, Math.min(Math.max(1, limit), LIMITS.list))
      return rows.map((r) => ({ ...toEntry(r), rank: r.rank }))
    },

    list({ confidence = null, kind = null, status = 'active', limit = 50, project = null } = {}) {
      const s = scopeSql(scopeOf(project), 'project', legacy)
      return db
        .prepare(
          `SELECT * FROM knowledge WHERE status = ? AND (? IS NULL OR confidence = ?) AND (? IS NULL OR kind = ?)${s.sql}
           ORDER BY updated_at DESC, id DESC LIMIT ?`,
        )
        .all(status, confidence, confidence, kind, kind, ...s.params, Math.min(Math.max(1, limit), LIMITS.list))
        .map(toEntry)
    },

    /**
     * Take a record out of use as out of date, keeping it for the record.
     * Unlike remove() nothing is erased; unlike a supersession nothing has to
     * replace it. The reason is kept.
     */
    retire(id, reason = '') {
      if (legacy) throw needsMigration('retiring a record')
      const why = clean(reason, LIMITS.topic, 'reason')
      return tx(() => {
        need(id)
        db.prepare("UPDATE knowledge SET status = 'retired', retired_reason = ?, updated_at = ? WHERE id = ?").run(why, stamp(), id)
        return toEntry(q.byId.get(id))
      })
    },

    /** When a record should be looked at again (an ISO date), or null for never. */
    setReview(id, reviewAfter) {
      if (legacy) throw needsMigration('a review date')
      if (reviewAfter !== null && Number.isNaN(Date.parse(reviewAfter))) throw new KnowledgeError('bad-date', `not a date: ${reviewAfter}`)
      return tx(() => {
        need(id)
        db.prepare('UPDATE knowledge SET review_after = ?, updated_at = ? WHERE id = ?').run(reviewAfter, stamp(), id)
        return toEntry(q.byId.get(id))
      })
    },

    /**
     * Active records that may no longer hold, each with why: expired, due for
     * review, or a candidate nobody has looked at for `pendingDays`. Finds;
     * changes nothing.
     */
    stale({ pendingDays = 14, project = null, limit = LIMITS.list } = {}) {
      if (legacy) throw needsMigration('finding stale records')
      const at = now()
      const iso = at.toISOString()
      const old = new Date(at.getTime() - pendingDays * 86_400_000).toISOString()
      const s = scopeSql(scopeOf(project))
      return db
        .prepare(
          `SELECT * FROM knowledge WHERE status = 'active'${s.sql}
             AND ((expires_at IS NOT NULL AND expires_at <= ?) OR (review_after IS NOT NULL AND review_after <= ?)
                  OR (confidence = 'unverified' AND updated_at <= ?))
           ORDER BY id LIMIT ?`,
        )
        .all(...s.params, iso, iso, old, Math.min(Math.max(1, limit), LIMITS.list))
        .map((r) => {
          const e = toEntry(r)
          const why = e.expiresAt && e.expiresAt <= iso ? 'expired' : e.reviewAfter && e.reviewAfter <= iso ? 'review-due' : 'pending-too-long'
          return { ...e, why }
        })
    },

    /** Count a use. Kept apart from reads so a search alone never changes anything. */
    touch(id) {
      db.prepare('UPDATE knowledge SET hits = hits + 1 WHERE id = ?').run(id)
    },

    stats() {
      const rows = db.prepare('SELECT confidence, status, COUNT(*) AS n FROM knowledge GROUP BY confidence, status').all()
      const out = { total: 0, verified: 0, unverified: 0, superseded: 0, retired: 0 }
      for (const r of rows) {
        out.total += r.n
        if (r.status === 'superseded') out.superseded += r.n
        else if (r.status === 'retired') out.retired += r.n
        else out[r.confidence] += r.n
      }
      return out
    },

    /** The schema of the file as opened: 1 (compatibility mode), 2 or 3. */
    schemaVersion: version || SCHEMA_VERSION,
    /** True for a schema-1 file: what needs schema 2 refuses until migrateKnowledge has run. */
    needsMigration: legacy,
    /** Kept for callers of the earlier draft; opening never migrates, so never a backup. */
    migrationBackup: null,

    close() {
      db.close()
    },

    [DB]: db,
  }
}
