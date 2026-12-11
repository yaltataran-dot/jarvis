import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledge } from '../bridge/knowledge.mjs'
import { createPanelQueries } from '../bridge/panel/queries.mjs'

function fixture(testContext, setup) {
  const dir = mkdtempSync(join(process.cwd(), '.panel-db-'))
  testContext.after(() => rmSync(dir, { recursive: true, force: true }))
  openKnowledge({ dir }).close?.()
  const file = join(dir, 'knowledge.db'); const db = new DatabaseSync(file)
  const ins = db.prepare("INSERT INTO knowledge (kind, project, topic, question, qkey, answer, provenance, confidence, status, review_after, expires_at, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
  const t = '2026-12-01T00:00:00Z'
  ins.run('fact', 'tech', '', 'Где лежат ключи', 'где лежат ключи', 'Только в защищённом каталоге.', 'user-explicit', 'verified', 'active', null, null, '', t, '2026-12-02T00:00:00Z')
  ins.run('fact', 'tech', '', 'Где лежат ключи?', 'где лежат ключи', 'В общей папке всех пользователей.', 'model', 'unverified', 'active', null, null, '', t, '2026-12-03T00:00:00Z')
  ins.run('fact', 'tech', '', 'Устаревшее', 'устаревшее', 'Нужно перепроверить.', 'model', 'verified', 'active', '2026-11-01T00:00:00Z', null, '', t, t)
  ins.run('fact', 'yug-transfer', '', 'Секрет', 'секрет', 'pass' + 'word = hunter2hunter2', 'model', 'verified', 'active', null, null, '', t, t)
  ins.run('fact', 'helpers', '', 'Архив', 'архив', 'Старая запись из архива.', 'model', 'verified', 'retired', null, null, '', t, t)
  db.prepare("INSERT INTO memory_audit (at, principal, via, action, project, target, target_id, outcome, detail) VALUES (?,?,?,?,?,?,?,?,?)").run(t, 'claude', 'cli', 'submit', 'tech', 'knowledge', 2, 'candidate', '')
  setup?.(db, ins)
  db.close()
  return createPanelQueries({ dbFile: file, now: () => new Date('2026-12-11T00:00:00Z') })
}

test('overview counts, stale, contradictions and candidates', (t) => {
  const o = fixture(t).overview()
  assert.equal(o.knowledge.total, 5)
  assert.deepEqual(o.knowledge.byStatus, { active: 4, retired: 1 })
  assert.equal(o.stale, 1); assert.equal(o.contradictions, 1); assert.equal(o.candidates, 1); assert.equal(o.audit, 1)
})

test('search, contradictions, stale, archive and history are bounded and read-only', (t) => {
  const q = fixture(t)
  assert.equal(q.search({ q: 'КЛЮЧИ', project: 'tech' }).length, 2)
  assert.equal(q.search({ q: 'ключи', project: 'nonsense' }).length, 2) // an unknown project is ignored, not injected
  assert.equal(q.search({ q: "%' zzzqq; DROP TABLE knowledge --" }).length, 0)
  const c = q.contradictions(); assert.equal(c.length, 1); assert.equal(c[0].records.length, 2)
  assert.equal(q.stale().length, 1)
  assert.equal(q.archive()[0].project, 'helpers')
  assert.equal(q.history()[0].principal, 'claude')
  assert.ok(q.search({ limit: 100000 }).length <= 100)
})

test('a record with a secret shows only its id (the panel never displays what the vault withholds)', (t) => {
  const q = fixture(t)
  const rows = q.search({ project: 'yug-transfer' })
  assert.deepEqual(Object.keys(rows[0]).sort(), ['id', 'project', 'withheld'])
  assert.deepEqual(q.search({ q: 'СЕКРЕТ', project: 'yug-transfer' }), [])
  assert.deepEqual(q.search({ q: 'password' }), [])
  assert.deepEqual(q.search({ q: '!', project: 'yug-transfer' }), [])
  assert.doesNotMatch(JSON.stringify(q.overview()), /hunter2/)
})

test('metadata is inspected before matching or returning rows', (t) => {
  const secret = 'pass' + 'word = hunter2hunter2'
  const q = fixture(t, (db) => {
    db.prepare('UPDATE knowledge SET provenance = ? WHERE id = 2').run(secret)
    db.prepare('UPDATE knowledge SET provenance = ? WHERE id = 3').run(secret)
    db.prepare('UPDATE knowledge SET source = ?, answer = ?, review_after = ? WHERE id = 4').run(secret, 'Ordinary answer.', '2026-11-01T00:00:00Z')
    db.prepare('UPDATE knowledge SET provenance = ? WHERE id = 5').run(secret)
    db.prepare('INSERT INTO memory_audit (at, principal, via, action, project, target, target_id, outcome, detail) VALUES (?,?,?,?,?,?,?,?,?)').run('2026-12-05T00:00:00Z', secret, 'cli', 'submit', 'tech', 'knowledge', 2, 'candidate', '')
  })
  assert.deepEqual(q.search({ q: 'КЛЮЧИ' }).map((row) => row.id), [1])
  assert.deepEqual(q.search({ status: 'retired' })[0], { id: 5, project: 'helpers', withheld: true })
  assert.deepEqual(q.contradictions()[0].records[1], { id: 2, project: 'tech', withheld: true })
  assert.deepEqual(q.stale().sort((a, b) => a.id - b.id), [
    { id: 3, project: 'tech', withheld: true },
    { id: 4, project: 'yug-transfer', withheld: true },
  ])
  assert.deepEqual(q.archive()[0], { id: 5, project: 'helpers', withheld: true })
  assert.deepEqual(q.history()[0], { id: 2, project: 'tech', withheld: true })
})

test('search considers at most the newest 2000 candidates for the selected project and status', (t) => {
  const q = fixture(t, (db, ins) => {
    const time = '2026-12-10T00:00:00Z'
    db.exec('BEGIN')
    for (let i = 0; i < 2000; i++) {
      ins.run('fact', 'tech', '', 'Шум', 'шум ' + i, 'Шум', 'model', 'verified', 'active', null, null, '', time, time)
    }
    db.exec('COMMIT')
  })
  assert.deepEqual(q.search({ q: 'КЛЮЧИ', project: 'tech' }), [])
  assert.equal(q.search({ q: 'ШУМ', project: 'tech', limit: 1 }).length, 1)
  assert.equal(q.search({ q: 'АРХИВ', project: 'helpers', status: 'retired' }).length, 1)
})
