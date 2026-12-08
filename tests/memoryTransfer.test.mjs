import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { migrateKnowledge } from '../bridge/knowledge.mjs'
import { exportChanges, importChanges } from '../bridge/memoryTransfer.mjs'

const fixture = readFileSync(new URL('./fixtures/knowledge-v2.sql', import.meta.url), 'utf8')
const lines = (file) => readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse)

function useDb(file, fn) {
  const db = new DatabaseSync(file)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

function setup(t) {
  const dir = mkdtempSync(join(process.cwd(), '.memory-transfer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'knowledge.db')
  const to = join(dir, 'changes.jsonl')
  useDb(file, (db) => db.exec(`
    ${fixture}
    INSERT INTO knowledge (id, kind, answer, provenance, confidence, created_at, updated_at)
    VALUES (11, 'fact', 'original', 'seed', 'verified', 'before', 'before'),
           (12, 'fact', 'retained', 'seed', 'verified', 'before', 'before');
  `))
  const { backup: baseline } = migrateKnowledge({ dir })
  useDb(file, (db) => db.exec(`
    PRAGMA journal_mode = WAL;
    UPDATE knowledge SET answer = 'revised' WHERE id = 11;
    DELETE FROM knowledge WHERE id = 12;
    INSERT INTO knowledge (id, kind, project, answer, provenance, confidence, created_at, updated_at)
    VALUES (20, 'fact', 'jarvis', 'newknowledge', 'seed', 'verified', 'after', 'after'),
           (21, 'fact', 'tech', 'technical', 'seed', 'verified', 'after', 'after');
    INSERT INTO tasks (id, project, goal, created_at, updated_at)
    VALUES (30, 'jarvis', 'newtask', 'after', 'after');
    INSERT INTO episodes (id, project, task_id, kind, summary, created_at)
    VALUES (40, 'jarvis', 30, 'request', 'newepisode', 'after');
    INSERT INTO skills (id, project, name, nkey, applies_when, steps, status, provenance, created_at, updated_at)
    VALUES (50, 'jarvis', 'newskill', 'skill', 'when', 'steps', 'verified', 'seed', 'after', 'after');
    INSERT INTO lessons (id, project, signature, problem, first_seen, last_seen, updated_at)
    VALUES (60, 'jarvis', 'lesson', 'newlesson', 'after', 'after', 'after');
    INSERT INTO voice_aliases (id, heard, pkey, intent, provenance, created_at, updated_at)
    VALUES (70, 'phrase', 'phrase', 'test', 'seed', 'after', 'after');
    INSERT INTO memory_audit (id, at, principal, action, project, target, target_id, outcome)
    VALUES (80, 'after', 'codex', 'submit', 'tech', 'knowledge', 21, 'accepted');
    INSERT INTO memory_submission_keys VALUES ('codex', 'testhash', 'tech', 'knowledge', 21);
  `))
  return { dir, file, baseline, to }
}

function hits(db, table, term) {
  return db.prepare(`SELECT rowid FROM ${table}_fts WHERE ${table}_fts MATCH ? ORDER BY rowid`).all(term)
    .map(({ rowid }) => rowid)
}

test('replays a v3 export into v2 with the same ids, FTS, and retryable leftovers', (t) => {
  const { dir, file, baseline, to } = setup(t)
  const restored = join(dir, 'restored.db')
  // Export while changes are still in the WAL.
  useDb(file, (db) => {
    db.exec("UPDATE knowledge SET updated_at = 'wal' WHERE id = 20")
    assert.equal(exportChanges({ file, baseline, to }).rows, 11)
  })
  const [header] = lines(to)
  assert.deepEqual([header.format, header.schema, header.baselineSchema], [1, 3, 2])
  assert.deepEqual(header.tables, ['episodes', 'knowledge', 'lessons', 'memory_audit', 'memory_submission_keys', 'skills', 'tasks', 'voice_aliases'])
  assert.equal(statSync(to).mode & 0o777, 0o600)
  const original = readFileSync(to, 'utf8')
  assert.throws(() => exportChanges({ file, baseline, to }), { code: 'EEXIST' })
  assert.equal(readFileSync(to, 'utf8'), original)

  copyFileSync(baseline, restored)
  let reported
  const result = importChanges({ file: restored, from: to, report: (summary) => { reported = summary } })
  assert.deepEqual(reported, result)
  assert.deepEqual([result.inserted, result.updated, result.deleted, result.unchanged], [6, 1, 1, 0])
  assert.deepEqual(result.conflicts, [])
  assert.equal(statSync(result.backup).mode & 0o777, 0o600)
  assert.equal(statSync(result.leftover).mode & 0o777, 0o600)
  assert.deepEqual(lines(result.leftover).slice(1).map(({ table, key }) => [table, key]), [
    ['knowledge', [21]], ['memory_audit', [80]], ['memory_submission_keys', ['codex', 'testhash']],
  ])
  useDb(result.backup, (db) => {
    assert.deepEqual(hits(db, 'knowledge', 'original'), [11])
    assert.deepEqual(hits(db, 'knowledge', 'newknowledge'), [])
  })
  useDb(restored, (db) => {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(hits(db, 'knowledge', 'revised OR newknowledge OR retained'), [11, 12, 20])
    assert.deepEqual(hits(db, 'knowledge', 'original OR technical'), [])
    assert.deepEqual(hits(db, 'episodes', 'newepisode'), [40])
    assert.deepEqual(hits(db, 'skills', 'newskill'), [50])
    assert.deepEqual(hits(db, 'lessons', 'newlesson'), [60])
    assert.equal(db.prepare('SELECT updated_at FROM knowledge WHERE id = 20').get().updated_at, 'wal')
    assert.equal(db.prepare('SELECT goal FROM tasks WHERE id = 30').get().goal, 'newtask')
    assert.equal(db.prepare('SELECT heard FROM voice_aliases WHERE id = 70').get().heard, 'phrase')
  })
  const retry = importChanges({ file: restored, from: to })
  assert.deepEqual([retry.inserted, retry.updated, retry.unchanged], [0, 0, 7])
  assert.deepEqual(retry.conflicts, [])
  assert.deepEqual(retry.leftovers, result.leftovers)
})

test('replays everything supported by v3, including the composite submission key', (t) => {
  const { dir, file, baseline, to } = setup(t)
  const target = join(dir, 'v3')
  mkdirSync(target)
  const restored = join(target, 'knowledge.db')
  copyFileSync(baseline, restored)
  migrateKnowledge({ dir: target })
  exportChanges({ file, baseline, to })
  const result = importChanges({ file: restored, from: to })
  assert.deepEqual([result.inserted, result.updated, result.deleted, result.leftover], [9, 1, 1, null])
  useDb(restored, (db) => {
    assert.deepEqual(hits(db, 'knowledge', 'technical'), [21])
    assert.equal(db.prepare('SELECT target_id FROM memory_audit WHERE id = 80').get().target_id, 21)
    assert.equal(db.prepare("SELECT target_id FROM memory_submission_keys WHERE principal = 'codex' AND key_hash = 'testhash'").get().target_id, 21)
  })
})

test('reports changed-row and new-id conflicts and columns the target lacks', (t) => {
  const { dir, file, baseline, to } = setup(t)
  const restored = join(dir, 'restored.db')
  copyFileSync(baseline, restored)
  useDb(file, (db) => db.exec("ALTER TABLE knowledge ADD COLUMN extra TEXT DEFAULT 'extra'"))
  useDb(restored, (db) => db.exec(`
    UPDATE knowledge SET answer = 'local' WHERE id = 11;
    INSERT INTO knowledge (id, kind, answer, provenance, confidence, created_at, updated_at)
    VALUES (20, 'fact', 'occupied', 'seed', 'verified', 'local', 'local');
  `))
  exportChanges({ file, baseline, to })
  const result = importChanges({ file: restored, from: to })
  assert.deepEqual(result.conflicts, [
    { table: 'knowledge', key: [11], op: 'changed' },
    { table: 'knowledge', key: [20], op: 'new' },
  ])
  assert.deepEqual(result.droppedColumns.filter(({ table, key }) => table === 'knowledge' && key[0] === 11),
    [{ table: 'knowledge', key: [11], columns: ['evidence', 'task_ref', 'extra'] }])
  useDb(restored, (db) => {
    assert.deepEqual(hits(db, 'knowledge', 'local OR occupied'), [11, 20])
    assert.deepEqual(hits(db, 'knowledge', 'revised OR newknowledge'), [])
  })
})

test('a verification failure rolls back all replayed rows and leaves the verified backup', (t) => {
  const { dir, file, baseline, to } = setup(t)
  const restored = join(dir, 'restored.db')
  copyFileSync(baseline, restored)
  useDb(restored, (db) => db.exec(`
    CREATE TRIGGER extra_task AFTER INSERT ON tasks WHEN new.id = 30 BEGIN
      INSERT INTO tasks (id, project, goal, created_at, updated_at)
      VALUES (31, 'jarvis', 'extra task', 'after', 'after');
    END;
  `))
  exportChanges({ file, baseline, to })
  assert.throws(() => importChanges({ file: restored, from: to }), /row count mismatch in tasks/)
  const copies = readdirSync(dir).filter((name) => name.startsWith('restored.db.before-import-'))
  assert.equal(copies.length, 1)
  useDb(join(dir, copies[0]), (db) => assert.deepEqual(hits(db, 'knowledge', 'original'), [11]))
  useDb(restored, (db) => {
    assert.deepEqual(hits(db, 'knowledge', 'original'), [11])
    assert.deepEqual(hits(db, 'knowledge', 'revised OR newknowledge'), [])
    assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 0)
  })
})

test('discovers ordinary tables and preserves SQLite values with a composite primary key', (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.memory-transfer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const baseline = join(dir, 'baseline.db')
  const file = join(dir, 'current.db')
  const to = join(dir, 'changes.jsonl')
  useDb(baseline, (db) => db.exec(`
    CREATE TABLE "more memory" (owner TEXT, id INTEGER, payload, score, label TEXT, PRIMARY KEY (owner, id));
    INSERT INTO "more memory" VALUES ('jarvis', 9007199254740993, X'01FF', 1, 'oldlabel');
    CREATE VIRTUAL TABLE other_index USING fts5(label, content='more memory');
    INSERT INTO other_index (other_index) VALUES ('rebuild');
    PRAGMA user_version = 3;
  `))
  copyFileSync(baseline, file)
  useDb(file, (db) => db.exec(`
    ALTER TABLE "more memory" ADD COLUMN detail TEXT DEFAULT 'new column';
    UPDATE "more memory" SET payload = X'00FF', score = 1.0, label = 'newlabel';
  `))
  exportChanges({ file, baseline, to })
  const result = importChanges({ file: baseline, from: to })
  assert.equal(result.updated, 1)
  assert.deepEqual(result.droppedColumns, [
    { table: 'more memory', key: ['jarvis', { integer: '9007199254740993' }], columns: ['detail'] },
  ])
  useDb(baseline, (db) => {
    const row = db.prepare('SELECT hex(payload) AS payload, typeof(score) AS type FROM "more memory"').get()
    assert.deepEqual([row.payload, row.type], ['00FF', 'real'])
    assert.equal(db.prepare("SELECT count(*) AS n FROM other_index WHERE other_index MATCH 'newlabel'").get().n, 1)
  })
  assert.equal(importChanges({ file: baseline, from: to }).unchanged, 1)
})
