import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, linkSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, symlinkSync, mkdirSync, statSync, readdirSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledge } from '../bridge/knowledge.mjs'
import { exportVault, loadRows, readManifest, syncVault, writeManifest } from '../bridge/vault/export.mjs'
import { buildVault, sha } from '../bridge/vault/model.mjs'

const tempDirs = []
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(process.cwd(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function makeDb(rowsSpec = []) {
  const dir = tempDir('.vault-db-')
  openKnowledge({ dir }).close?.()
  const db = new DatabaseSync(join(dir, 'knowledge.db'))
  const now = '2026-12-01T10:00:00Z'
  const ins = db.prepare("INSERT INTO knowledge (kind, project, topic, question, qkey, answer, provenance, confidence, status, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
  for (const r of rowsSpec) ins.run(r.kind ?? 'fact', r.project ?? 'tech', '', r.q, r.q.toLowerCase(), r.a, 'user-explicit', 'verified', r.status ?? 'active', '', now, now)
  db.close()
  return { dir, file: join(dir, 'knowledge.db') }
}
const tmp = () => tempDir('.vault-out-')
const spec = [{ q: 'Как хранить ключи', a: 'Только в защищённом каталоге с правами 600.', kind: 'decision' }, { q: 'Старый способ хранения', a: 'Хранили в общем каталоге всех.', status: 'retired' }, { q: 'Пароль почты', a: 'pass' + 'word = hunter2hunter2 вход' }]

test('export from a real database: layers, withholding, private modes, idempotent second run', () => {
  const { file } = makeDb(spec); const root = tmp()
  const first = exportVault({ dbFile: file, root })
  assert.ok(first.written.some(p => p.startsWith('WIKI/tech/decision/1-')))
  assert.ok(first.written.some(p => p.startsWith('ARCHIVE/tech/fact/2-')))
  assert.equal(first.withheld, 1)
  assert.deepEqual(first.withheldReasons, ['secret'])
  const all = first.written.map(p => readFileSync(join(root, p), 'utf8')).join('\n')
  assert.doesNotMatch(all, /hunter2/)
  assert.equal(statSync(join(root, 'WIKI')).mode & 0o777, 0o700)
  assert.equal(statSync(join(root, first.written[0])).mode & 0o777, 0o600)
  const second = exportVault({ dbFile: file, root })
  assert.equal(second.written.length, 0); assert.equal(second.removed.length, 0); assert.equal(second.unchanged, first.written.length)
})

test('delete the vault and export again: identical files (the vault is disposable)', () => {
  const { file } = makeDb(spec); const a = tmp(), b = tmp()
  exportVault({ dbFile: file, root: a }); exportVault({ dbFile: file, root: b })
  const read = (root) => Object.fromEntries(Object.keys(readManifest(root).files).sort().map(p => [p, readFileSync(join(root, p), 'utf8')]))
  assert.deepEqual(read(a), read(b))
})

test('the owner\'s edit is never overwritten or deleted; a database change waits as a conflict', () => {
  const { file } = makeDb(spec); const root = tmp()
  const first = exportVault({ dbFile: file, root })
  const target = first.written.find(p => p.startsWith('WIKI/tech/decision/'))
  writeFileSync(join(root, target), readFileSync(join(root, target), 'utf8').replace('600', '700 по моему мнению'))
  const db = new DatabaseSync(file); db.prepare("UPDATE knowledge SET answer = 'Только в сейфе с правами 600.', updated_at = '2026-12-05T00:00:00Z' WHERE id = 1").run(); db.close()
  const again = exportVault({ dbFile: file, root })
  assert.deepEqual(again.edited, [target])
  assert.match(readFileSync(join(root, target), 'utf8'), /700 по моему мнению/)
  assert.equal(readManifest(root).files[target].edited, true)
  const db2 = new DatabaseSync(file); db2.prepare('DELETE FROM knowledge WHERE id = 1').run(); db2.close()
  const gone = exportVault({ dbFile: file, root })
  assert.deepEqual(gone.kept, [target]); assert.ok(existsSync(join(root, target)))
})

test('a record removed from the base removes its untouched note; dry run writes nothing', () => {
  const { file } = makeDb(spec); const root = tmp()
  const dry = exportVault({ dbFile: file, root, dryRun: true })
  assert.ok(dry.written.length > 0); assert.equal(existsSync(join(root, 'WIKI')), false)
  exportVault({ dbFile: file, root })
  const db = new DatabaseSync(file); db.prepare('DELETE FROM knowledge WHERE id = 2').run(); db.close()
  const r = exportVault({ dbFile: file, root })
  assert.equal(r.removed.length, 1); assert.match(r.removed[0], /^ARCHIVE\//)
})

test('the connection is read-only; a symlinked folder cannot redirect writes; paths cannot leave the vault', () => {
  const { file } = makeDb(spec)
  assert.throws(() => { const db = new DatabaseSync(file, { readOnly: true }); try { db.prepare("INSERT INTO knowledge (kind, project, question, qkey, answer, provenance, confidence, status, created_at, updated_at) VALUES ('fact','tech','q','q','a','seed','verified','active','x','x')").run() } finally { db.close() } })
  const outside = tempDir('.vault-outside-'); const root = tmp()
  symlinkSync(outside, join(root, 'WIKI'))
  assert.throws(() => exportVault({ dbFile: file, root }), /unsafe vault path/)
  assert.deepEqual(readdirSync(outside), [])
  assert.throws(() => syncVault(tmp(), new Map([['../escape.md', { id: 'x', hash: 'h', text: 't' }]])), /leaves the vault/)
})

test('only report documents of the docs folder are exported', () => {
  const { file } = makeDb(spec); const docs = tmp(); const root = tmp()
  writeFileSync(join(docs, 'otchet-plan-1.md'), '# Отчёт\n\nГотово.'); writeFileSync(join(docs, 'private-notes.md'), 'не для хранилища'); writeFileSync(join(docs, 'otchet-x.txt'), 'x')
  const r = exportVault({ dbFile: file, root, docsDir: docs })
  assert.ok(r.written.includes('OUTPUT/otchet-plan-1.md')); assert.equal(r.written.some(p => /private|\.txt/.test(p)), false)
  assert.equal(loadRows(file, { docsDir: docs }).docs.length, 1)
  assert.ok(buildVault(loadRows(file)).notes.size > 0)
})

test('export repairs owned vault modes and skips oversized notes', (t) => {
  const root = tmp()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const notes = buildVault({ knowledge: [{ id: 1, project: 'tech', kind: 'fact', question: 'A title', answer: 'A body', status: 'active' }] }).notes
  const path = [...notes.keys()].find((name) => name.startsWith('WIKI/'))
  syncVault(root, notes)
  chmodSync(root, 0o755)
  chmodSync(join(root, 'WIKI'), 0o755)
  chmodSync(join(root, path), 0o644)
  const report = syncVault(root, notes)
  assert.equal(report.modesFixed, 3)
  assert.equal(statSync(root).mode & 0o777, 0o700)
  assert.equal(statSync(join(root, 'WIKI')).mode & 0o777, 0o700)
  assert.equal(statSync(join(root, path)).mode & 0o777, 0o600)
  const oversized = 'x'.repeat(256 * 1024 + 1)
  writeFileSync(join(root, path), oversized)
  assert.deepEqual(syncVault(root, notes).tooBig, [path])
  assert.deepEqual(syncVault(root, new Map()).tooBig, [path])
  assert.equal(statSync(join(root, path)).size, oversized.length)
})

test('export rechecks a replacement and preserves receipts written during the run', (t) => {
  const root = tmp()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = 'WIKI/tech/note/1-note.md'
  const note = { id: 'jarvis:knowledge:1', project: 'tech', text: 'Original', hash: sha('Original') }
  syncVault(root, new Map([[path, note]]))
  const otherHash = sha('Previously imported')
  const latestHash = sha('Current import')
  let saved = false
  const replacement = { ...note, hash: sha('Replacement'), get text() {
    if (!saved) { writeFileSync(join(root, path), 'Obsidian save'); saved = true }
    return 'Replacement'
  } }
  const report = syncVault(root, new Map([[path, replacement]]), { now() {
    const manifest = readManifest(root)
    manifest.files[path].imported = { hash: latestHash }
    manifest.files[path].importedHashes = [latestHash, otherHash]
    writeManifest(root, manifest)
    return new Date()
  } })
  assert.deepEqual(report.edited, [path])
  assert.deepEqual(report.written, [])
  assert.equal(readFileSync(join(root, path), 'utf8'), 'Obsidian save')
  assert.deepEqual(readManifest(root).receipts, { [sha(path) + ':' + otherHash]: true, [sha(path) + ':' + latestHash]: true })
})

test('export takes over stale dead or empty locks and preserves live locks', (t) => {
  const root = tmp()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const lock = join(root, '.jarvis-vault', 'lock')
  const old = new Date(Date.now() - 61_000)
  for (const marker of [null, 'pid-2147483647']) {
    mkdirSync(lock, { recursive: true })
    if (marker) writeFileSync(join(lock, marker), '')
    assert.throws(() => syncVault(root, new Map()), /Vault is locked/)
    utimesSync(lock, old, old)
    assert.equal(syncVault(root, new Map()).truncated, false)
    assert.equal(existsSync(lock), false)
  }
  mkdirSync(lock)
  writeFileSync(join(lock, `pid-${process.pid}`), '')
  utimesSync(lock, old, old)
  assert.throws(() => syncVault(root, new Map()), /Vault is locked/)
})

test('lock publication includes the owner marker and stale takeover rechecks it', (t) => {
  const root = tmp()
  const lock = join(root, '.jarvis-vault', 'lock')
  const marker = `pid-${process.pid}`
  const rename = fs.renameSync
  let published = false
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === lock) {
      assert.equal(existsSync(join(from, marker)), true)
      assert.equal(existsSync(lock), false)
      published = true
    }
    return rename(from, to)
  })
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to)
    writeFileSync(join(lock, marker), '')
  })
  syncBuiltinESMExports()
  try {
    syncVault(root, new Map())
    assert.equal(published, true)
    mkdirSync(lock)
    const old = new Date(Date.now() - 61_000)
    utimesSync(lock, old, old)
    assert.throws(() => syncVault(root, new Map()), { code: 'VAULT_LOCKED' })
    assert.deepEqual(readdirSync(lock), [marker])
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test('manifest paths must match their generated layer, project and id', (t) => {
  const root = tmp()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const hash = sha('body')
  const entry = { id: 'jarvis:knowledge:1', project: 'tech', hash }
  const rejected = ['owner.md', 'WIKI/shared/fact/1-note.md', 'WIKI/tech/fact/2-note.md',
    'WIKI/tech//fact/1-note.md', 'WIKI/tech/../fact/1-note.md', 'WIKI/tech/fact/1-note.txt',
    'RAW/tech/episodes/2026-12-10.md', 'OUTPUT/report.md', 'SCHEMAS/layers.md', 'OUTPUT/_owner.md']
  writeFileSync(join(root, 'owner.md'), 'body')
  mkdirSync(join(root, 'OUTPUT'))
  writeFileSync(join(root, 'OUTPUT/_owner.md'), 'body')
  const files = Object.fromEntries(rejected.map((path) => [path, entry]))
  files['OUTPUT/_owner.md'] = { id: 'jarvis:document:_owner.md', project: 'shared', hash }
  writeManifest(root, { files })
  const report = syncVault(root, new Map())
  assert.deepEqual(report.manifestIssues, rejected)
  assert.deepEqual(report.removed, [])
  assert.equal(readFileSync(join(root, 'owner.md'), 'utf8'), 'body')
  assert.equal(readFileSync(join(root, 'OUTPUT/_owner.md'), 'utf8'), 'body')
})

test('obsolete generated files are removed before current notes use the budget', (t) => {
  const root = tmp()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const old = 'SCHEMAS/obsolete.md'
  const note = { id: 'jarvis:schema:obsolete', project: 'shared', text: 'body', hash: sha('body') }
  syncVault(root, new Map([[old, note]]))
  const current = new Map(Array.from({ length: 20000 }, (_, i) =>
    [`SCHEMAS/n${i}.md`, { ...note, id: `jarvis:schema:n${i}` }]))
  const report = syncVault(root, current, { dryRun: true })
  assert.deepEqual(report.removed, [old])
  assert.equal(report.written.length, 19999)
  assert.equal(report.truncated, true)

  writeFileSync(join(root, old), 'Owner edit.')
  const kept = syncVault(root, current, { dryRun: true })
  assert.deepEqual(kept.kept, [old])
  assert.deepEqual(kept.removed, [])
  assert.equal(kept.written.length, 20000)
  assert.equal(kept.truncated, false)
})

test('export privatizes hard-linked notes without changing the other link', (t) => {
  const dir = tmp()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'vault')
  const notes = buildVault().notes
  const path = notes.keys().next().value
  syncVault(root, notes)
  const file = join(root, path)
  const other = join(dir, 'other.md')
  chmodSync(file, 0o644)
  linkSync(file, other)
  assert.equal(syncVault(root, notes).hardlinked, 1)
  assert.equal(statSync(other).mode & 0o777, 0o644)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.notEqual(statSync(other).ino, statSync(file).ino)
  assert.equal(readFileSync(other, 'utf8'), readFileSync(file, 'utf8'))
  const before = readFileSync(file, 'utf8')
  const secondLink = join(dir, 'second.md')
  linkSync(file, secondLink)
  const text = before + 'Updated schema.\n'
  notes.set(path, { ...notes.get(path), text, hash: sha(text) })
  assert.equal(syncVault(root, notes).hardlinked, 1)
  assert.equal(readFileSync(secondLink, 'utf8'), before)
  assert.equal(readFileSync(file, 'utf8'), text)
})
