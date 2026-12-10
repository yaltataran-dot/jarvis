import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildManifest, fingerprint, loadRules, ruleFields, signManifest } from '../ruleManifest.mjs'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'rules-lock-'))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const f = ruleFields({ id: 1, version: 1, project: 'helpers', audience: 'all', priority: 1, text: 'Правило.', enforcement: 'partial' })
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(signManifest(buildManifest({ environment: 'jarvis', active: [{ ...f, sha256: fingerprint(f) }] }), privateKey)))
  writeFileSync(join(dir, 'pub.pem'), publicKey)
  const state = join(dir, 'rules-state.json')
  const env = { JARVIS_RULES_MODE: 'required', JARVIS_RULES_FILE: join(dir, 'manifest.json'), JARVIS_RULES_PUBKEY: join(dir, 'pub.pem'), JARVIS_RULES_STATE: state }
  return { dir, state, lock: state + '.lock', env }
}
const plant = (lock, pid) => { mkdirSync(lock); if (pid !== undefined) writeFileSync(join(lock, 'pid'), String(pid)) }
const deadPid = () => { const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']); return Number(r.stdout) }

test('a lock left by a killed hub (dead owner) no longer blocks the rules for good', () => {
  const s = setup()
  plant(s.lock, deadPid())
  assert.equal(loadRules(s.env).mode, 'required')
  assert.equal(existsSync(s.lock), false) // taken over and released
  rmSync(s.dir, { recursive: true, force: true })
})

test('a lock without a pid file is stale only after a few seconds; a fresh one still blocks', () => {
  const s = setup()
  plant(s.lock)
  assert.throws(() => loadRules(s.env), { code: 'EEXIST' })
  const old = new Date(Date.now() - 60_000)
  utimesSync(s.lock, old, old)
  assert.equal(loadRules(s.env).mode, 'required')
  rmSync(s.dir, { recursive: true, force: true })
})

test('a lock held by a LIVE process keeps blocking, however old: two hubs never accept at once', () => {
  const s = setup()
  plant(s.lock, process.ppid)
  assert.throws(() => loadRules(s.env), { code: 'EEXIST' })
  const old = new Date(Date.now() - 3 * 3_600_000)
  utimesSync(s.lock, old, old)
  assert.throws(() => loadRules(s.env), { code: 'EEXIST' })
  assert.equal(existsSync(join(s.lock, 'pid')), true) // untouched
  rmSync(s.dir, { recursive: true, force: true })
})

test('a normal load leaves no lock behind and repeats cleanly', () => {
  const s = setup()
  loadRules(s.env); loadRules(s.env)
  assert.equal(existsSync(s.lock), false)
  rmSync(s.dir, { recursive: true, force: true })
})

test('a symlink or a file in the lock\'s place is never cleaned up; two contenders cannot both hold a lock', () => {
  const s = setup()
  const target = join(s.dir, 'elsewhere'); mkdirSync(target); writeFileSync(join(target, 'pid'), String(deadPid()))
  symlinkSync(target, s.lock)
  assert.throws(() => loadRules(s.env), { code: 'EEXIST' })
  assert.equal(existsSync(join(target, 'pid')), true) // the target of the link was left alone
  rmSync(s.lock); rmSync(s.dir, { recursive: true, force: true })
})
