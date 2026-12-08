#!/usr/bin/env node
/**
 * Roll the JARVIS bridge back to a backup WITHOUT losing what the memory learned since (owner TZ stage 3, §17).
 *
 *   node memorySafeRollback.mjs <backup-dir> [--kb ./data] [--bridge .]
 *                               [--service jarvis-bridge | --no-service] [--dry-run]
 *
 * <backup-dir> holds knowledge.db (the snapshot taken before the deploy), bridge-src.tgz and SHA256SUMS.
 * In order, stopping at the first failure (nothing after it is done; what was done is listed):
 *   1. the backup's checksums and the snapshot's integrity are checked;
 *   2. the service is stopped (a writer must not race the swap);
 *   3. the CURRENT database is copied aside (current-before-rollback-<time>.db) and verified — kept whatever happens;
 *   4. everything new or changed since the snapshot is exported (memoryTransfer.exportChanges) with ids and versions;
 *   5. the snapshot is put in place and the export imported into it (importChanges: same ids, conflicts and rows the
 *      older schema cannot hold are reported and kept in a leftover file — nothing silently dropped);
 *   6. the code is restored from bridge-src.tgz; the service is started and its /health checked.
 * The tool carries its own copy of memoryTransfer.mjs (installed beside it), so it works after the code went back.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const transferPath = existsSync(join(here, 'memoryTransfer.mjs')) ? join(here, 'memoryTransfer.mjs') : join(here, '..', 'bridge', 'memoryTransfer.mjs')
const { exportChanges, importChanges } = await import(transferPath)

const args = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : dflt
}
const valued = new Set(['--kb', '--bridge', '--service'])
const dir = args.find((a, i) => !a.startsWith('--') && !valued.has(args[i - 1]))
const kbDir = opt('kb', './data')
const bridgeDir = opt('bridge', '.')
const service = args.includes('--no-service') ? null : opt('service', 'jarvis-bridge')
const dry = args.includes('--dry-run')
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const done = []
const step = (line) => {
  done.push(line)
  process.stdout.write(`✔ ${line}\n`)
}
const fail = (msg) => {
  process.stderr.write(`✖ ${msg}\n${done.length ? `done before the failure:\n  ${done.join('\n  ')}\n` : ''}`)
  process.exit(2)
}

function integrity(file) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return { ok: db.prepare('PRAGMA integrity_check').get().integrity_check, version: db.prepare('PRAGMA user_version').get().user_version }
  } finally {
    db.close()
  }
}

function sqliteCopy(from, to) {
  const db = new DatabaseSync(from, { readOnly: true })
  try {
    db.prepare('VACUUM INTO ?').run(to)
  } finally {
    db.close()
  }
}

if (!dir || !existsSync(join(dir, 'knowledge.db'))) fail('usage: memorySafeRollback.mjs <backup-dir with knowledge.db, bridge-src.tgz, SHA256SUMS>')
const live = join(kbDir, 'knowledge.db')
try {
  // 1
  if (existsSync(join(dir, 'SHA256SUMS'))) execFileSync('sha256sum', ['-c', '--quiet', 'SHA256SUMS'], { cwd: dir, stdio: 'pipe' })
  else fail('no SHA256SUMS in the backup: its files cannot be trusted')
  const snap = integrity(join(dir, 'knowledge.db'))
  if (snap.ok !== 'ok') fail(`the snapshot fails its integrity check: ${snap.ok}`)
  step(`backup checked (schema ${snap.version}, checksums ok)`)
  if (dry) {
    process.stdout.write('dry run: nothing changed\n')
    process.exit(0)
  }
  // 2
  if (service) {
    execFileSync('systemctl', ['stop', service])
    step(`${service} stopped`)
  }
  // 3
  const keep = join(dir, `current-before-rollback-${stamp}.db`)
  sqliteCopy(live, keep)
  const cur = integrity(keep)
  if (cur.ok !== 'ok') fail(`the copy of the current database fails its check: ${cur.ok}`)
  step(`current database kept: ${keep} (schema ${cur.version})`)
  // 4
  const exported = join(dir, `changes-since-backup-${stamp}.jsonl`)
  const ex = exportChanges({ file: keep, baseline: join(dir, 'knowledge.db'), to: exported })
  step(`changes since the backup exported: ${ex.rows} rows → ${exported}`)
  // 5
  const staged = join(kbDir, `knowledge.db.rollback-${stamp}`)
  copyFileSync(join(dir, 'knowledge.db'), staged)
  const r = importChanges({ file: staged, from: exported })
  step(`imported into the snapshot: +${r.inserted} new, ${r.updated} updated, ${r.unchanged} unchanged, ${r.conflicts.length} conflicts, ${r.leftovers.length} kept aside${r.leftover ? ` (${r.leftover})` : ''}`)
  for (const side of ['-wal', '-shm']) rmSync(live + side, { force: true })
  renameSync(staged, live)
  for (const f of readdirSync(kbDir)) if (f.startsWith(`knowledge.db.rollback-${stamp}.before-import-`)) renameSync(join(kbDir, f), join(dir, f))
  execFileSync('chmod', ['600', live])
  step('database in place: the snapshot plus everything learned since')
  // 6
  if (existsSync(join(dir, 'bridge-src.tgz'))) {
    const tmp = join(bridgeDir, `.rollback-${stamp}`)
    mkdirSync(tmp)
    execFileSync('tar', ['xzf', join(dir, 'bridge-src.tgz'), '-C', tmp])
    for (const part of readdirSync(tmp)) {
      rmSync(join(bridgeDir, part), { recursive: true, force: true })
      renameSync(join(tmp, part), join(bridgeDir, part))
    }
    rmSync(tmp, { recursive: true, force: true })
    step('code restored from bridge-src.tgz')
  }
  if (service) {
    execFileSync('systemctl', ['start', service])
    execFileSync('sleep', ['6'])
    const health = execFileSync('curl', ['-s', '-m', '5', 'http://127.0.0.1:8787/health']).toString()
    if (!health.includes('"ok":true')) fail(`${service} started but /health is not ok`)
    step(`${service} started, /health ok`)
  }
} catch (err) {
  fail(err?.stderr?.toString?.() || err?.message || String(err))
}
