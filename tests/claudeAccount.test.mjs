// The engine's account from the panel, against a stand-in of the Claude Code CLI: no real sign-in, nothing leaves the machine.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { AccountError, createClaudeAccount, emailDigest } from '../bridge/claudeAccount.mjs'
import { listDocs, readDoc, readMemory, readSystem } from '../bridge/panelData.mjs'
import { createPanelDoor } from '../scripts/panel-door.mjs'
import { createUsageStats } from '../bridge/usageStats.mjs'

// The stand-in signs in as whoever the code says: «code-for-<name>».
const FAKE = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const dir = process.env.CLAUDE_CONFIG_DIR, file = path.join(dir, 'who')
const who = () => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }
const [a, b] = process.argv.slice(2)
if (a === 'auth' && b === 'status') console.log(JSON.stringify(who() ? { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro', email: who() } : { loggedIn: false }))
else if (a === 'auth' && b === 'logout') fs.rmSync(file, { force: true })
else if (a === 'auth' && b === 'login') {
  console.log("If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?state=abc")
  process.stdin.on('data', (d) => {
    if (String(d).startsWith('typo')) return console.log('Invalid code. Please make sure the full code was copied.')
    const m = /^code-for-([a-z]+)/.exec(String(d))
    if (!m) process.exit(1)
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, m[1] + '@example.org'); process.exit(0)
  })
} else if (a === '-p') console.log(JSON.stringify(who() && !who().startsWith('mute') ? { is_error: false, result: 'готов' } : { is_error: true, result: '' }))
`

function stand(t, { allowed = ['owner@example.org', 'second@example.org', 'mute@example.org'], health = () => true, rename = renameSync } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-account-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bin = join(home, 'claude'), profile = join(home, 'profile'), allowedFile = join(home, 'allowed')
  writeFileSync(bin, FAKE)
  chmodSync(bin, 0o755)
  mkdirSync(join(profile, 'skills'), { recursive: true })
  writeFileSync(join(profile, 'who'), 'owner@example.org')
  writeFileSync(join(profile, 'settings.json'), '{"a":1}')
  if (allowed.length) writeFileSync(allowedFile, `# allowed\n${allowed.map((e, i) => (i % 2 ? emailDigest(e) : e)).join('\n')}\n`)
  const log = [], restarts = []
  const account = createClaudeAccount({ bin, profile, home, allowedFile, restart: async () => restarts.push(readFileSync(join(profile, 'who'), 'utf8').trim()), healthy: async () => health(profile), log: (l) => log.push(l), rename })
  t.after(() => account.close())
  const current = () => readFileSync(join(profile, 'who'), 'utf8')
  return { account, profile, log, restarts, current, home, bin, allowedFile }
}
const signIn = async (account, name) => {
  await account.start()
  return account.code(`code-for-${name}`)
}

test('another allowed account: link, code, confirmation, then it takes over and the old one can come back', async (t) => {
  const { account, profile, current, restarts, log } = stand(t)
  const { url } = await account.start()
  assert.match(url, /^https:\/\/claude\.com\//)
  const { account: found } = await account.code('code-for-second')
  assert.deepEqual([found.email, found.allowed, found.digest], ['se***@example.org', true, undefined])
  assert.equal(current(), 'owner@example.org', 'nothing changes before the owner confirms')
  assert.equal((await account.status()).pending.state, 'verified')
  await account.activate()
  assert.equal(current(), 'second@example.org')
  assert.deepEqual(restarts, ['second@example.org'])
  assert.equal(readFileSync(join(profile, 'settings.json'), 'utf8'), '{"a":1}', 'engine settings carried over')
  assert.equal((await account.status()).canRollback, true)
  await account.rollback()
  assert.equal(current(), 'owner@example.org')
  writeFileSync(join(profile, 'history.jsonl'), 'h\n')
  await signIn(account, 'second')
  await account.activate()
  assert.equal(readFileSync(join(profile, 'history.jsonl'), 'utf8'), 'h\n', 'history goes with the engine')
  const archived = readdirSync(dirname(profile)).filter((n) => n.startsWith('profile.archive-'))
  assert.equal(archived.length, 1, 'an older spare profile is kept, not deleted')
  assert.equal(existsSync(join(dirname(profile), archived[0], 'who')), false, 'and signed out')
  assert.doesNotMatch(log.join(' '), /code-for|oauth|@example/, 'no code, link or address in the log')
})

test('an account that is not on the list never becomes the engine', async (t) => {
  const { account, profile, current, restarts } = stand(t)
  await account.start()
  await assert.rejects(account.code('code-for-stranger'), { code: 'not-allowed', status: 403 })
  assert.equal(current(), 'owner@example.org')
  assert.equal(existsSync(`${profile}.pending`), false)
  assert.equal(restarts.length, 0)
  await assert.rejects(account.activate(), { code: 'not-verified' })
})

test('no allowed list, a wrong code, or a new account that does not answer: the working one stays', async (t) => {
  await assert.rejects(stand(t, { allowed: [] }).account.start(), { code: 'no-allowed-list' })
  const s = stand(t)
  await s.account.start()
  await assert.rejects(s.account.code('; rm -rf /'), { code: 'bad-code' })
  await assert.rejects(s.account.code('typo-code-value'), { code: 'mistyped' })
  assert.equal((await s.account.status()).pending.state, 'waiting-code', 'a mistyped code may be typed again')
  await assert.rejects(s.account.code('wrong-code-value'), { code: 'refused' })
  await signIn(s.account, 'mute')
  await assert.rejects(s.account.activate(), { code: 'no-answer' })
  assert.equal(s.current(), 'owner@example.org')
})

test('the bridge does not come back with the new account: the previous one is restored', async (t) => {
  const s = stand(t, { health: (profile) => readFileSync(join(profile, 'who'), 'utf8').startsWith('owner') })
  await signIn(s.account, 'second')
  await assert.rejects(s.account.activate(), { code: 'rolled-back' })
  assert.equal(s.current(), 'owner@example.org')
  assert.deepEqual(s.restarts, ['second@example.org', 'owner@example.org'])
})

test('disconnecting signs the working account out, and one action runs at a time', async (t) => {
  const s = stand(t)
  const first = s.account.check()
  await assert.rejects(s.account.disconnect(), { code: 'busy' })
  assert.equal((await first).answered, true)
  assert.equal((await s.account.disconnect()).account.loggedIn, false)
  assert.equal((await s.account.check()).answered, false)
})

test('usage keeps numbers and names only', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-usage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'usage.json')
  const u = createUsageStats(file, { now: () => new Date('2026-12-12T10:00:00Z') })
  u.model('claude-opus-5')
  u.model('не имя модели: секрет')
  u.limit({ rateLimitType: 'five_hour', status: 'allowed', utilization: 42, resetsAt: 1_800_000_000, extra: 'x' })
  u.limit({ rateLimitType: 'чужое', status: 'allowed' })
  u.turn({ duration_ms: 4000, is_error: false, result: 'секретный ответ', usage: { input_tokens: 10, output_tokens: 5 } })
  u.turn({ duration_ms: 2000, is_error: true })
  const saved = readFileSync(file, 'utf8')
  assert.doesNotMatch(saved, /секрет|чужое|"extra"/)
  const again = createUsageStats(file).read()
  assert.equal(again.model.name, 'claude-opus-5')
  assert.equal(again.limits.five_hour.utilization, 42)
  assert.deepEqual(again.days['2026-12-12'], { turns: 2, errors: 1, ms: 6000, inputTokens: 10, outputTokens: 5 })
})

test('the panel door: only with its key, only the listed actions, and no internal text leaks out', async (t) => {
  const account = { status: async () => ({ ok: 1 }), code: async () => { throw new AccountError('bad-code', 'Неверный код.', 400) }, check: async () => { throw new Error('/root/secret path') } }
  const key = 'k'.repeat(40), log = []
  const server = createPanelDoor({ account, key, log: (l) => log.push(l) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const call = async (path, { method = 'GET', body, k = key } = {}) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, body, headers: { 'x-panel-key': k } })
    return [r.status, await r.json()]
  }
  assert.equal((await call('/status', { k: 'wrong' }))[0], 401)
  assert.deepEqual(await call('/status'), [200, { ok: 1 }])
  assert.equal((await call('/constructor'))[0], 404)
  assert.deepEqual(await call('/code', { method: 'POST', body: '{"code":"SECRETCODE"}' }), [400, { error: 'bad-code', message: 'Неверный код.' }])
  const [status, body] = await call('/check', { method: 'POST' })
  assert.equal(status, 500)
  assert.doesNotMatch(JSON.stringify(body) + log.join(' '), /secret|SECRETCODE/)
  assert.throws(() => createPanelDoor({ account, key: 'short' }))
})

test('the panel door reads documents and memory only, and masks anything like a key', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-docs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'plan.md'), '# План\nпароль: hunter2hunter2\nобычная строка\n')
  writeFileSync(join(dir, 'notes.txt'), 'x')
  symlinkSync('/etc/hostname', join(dir, 'link.md'))
  assert.deepEqual(listDocs(dir).map((d) => [d.name, d.title]), [['plan.md', 'План']])
  assert.match(readDoc(dir, 'plan.md').text, /скрыто[\s\S]*обычная строка/)
  assert.doesNotMatch(readDoc(dir, 'plan.md').text, /hunter2/)
  for (const name of ['link.md', '../plan.md', 'notes.txt', 'none.md']) assert.equal(readDoc(dir, name), null)

  const db = new DatabaseSync(join(dir, 'k.db'))
  db.exec(`CREATE TABLE knowledge(id INTEGER, kind, project, topic, question, answer, status, confidence, updated_at);
    CREATE TABLE lessons(id, project, problem, cause, fix, fix_status, occurrences, updated_at, retired);
    CREATE TABLE skills(id, project, name, applies_when, status, uses, successes, failures, updated_at);
    CREATE TABLE mandatory_rules(id, version, project, audience, priority, text, status, approved_at);
    INSERT INTO knowledge(id, answer) VALUES (1, 'ключ ghp_abcdefghij1234567890')`)
  db.close()
  assert.doesNotMatch(JSON.stringify(readMemory(join(dir, 'k.db'))), /ghp_/)

  const server = createPanelDoor({ account: {}, key: 'k'.repeat(40), views: { docs: async () => ({ docs: listDocs(dir) }), doc: async (n) => readDoc(dir, n) } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const get = async (path) => (await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { 'x-panel-key': 'k'.repeat(40) } })).status
  assert.equal(await get('/docs'), 200)
  assert.equal(await get('/docs/plan.md'), 200)
  assert.equal(await get('/docs/link.md'), 404)
  assert.equal(await get('/docs/..%2Fplan.md'), 404)
  assert.equal(await get('/memory'), 404)
})

test('the allowed list is changed from the panel; only digests and masked addresses are kept', async (t) => {
  const s = stand(t, { allowed: [] })
  assert.equal((await s.account.status()).switching, false)
  await assert.rejects(s.account.allow('не адрес'), { code: 'bad-email' })
  await s.account.allow(' Second@Example.org ')
  await s.account.allow('second@example.org')
  const { allowed, switching } = await s.account.status()
  assert.deepEqual([switching, allowed.length, allowed[0].email], [true, 1, 'Se***@Example.org'])
  assert.doesNotMatch(readFileSync(join(dirname(s.profile), 'allowed'), 'utf8'), /second@/i)
  await signIn(s.account, 'second')
  await s.account.disallow(allowed[0].id)
  await assert.rejects(s.account.activate(), { code: 'not-verified' }, 'a sign-in waiting for an address just removed is dropped')
  await assert.rejects(s.account.disallow(allowed[0].id), { code: 'not-found' })
})

test('a previous account that no longer works is not put back', async (t) => {
  const s = stand(t)
  await signIn(s.account, 'second')
  await s.account.activate()
  writeFileSync(join(`${s.profile}.previous`, 'who'), 'mute@example.org')
  await assert.rejects(s.account.rollback(), { code: 'previous-dead' })
  assert.equal(s.current(), 'second@example.org')
})

test('an address removed from the list does not come back through the previous profile', async (t) => {
  const s = stand(t)
  await signIn(s.account, 'second')
  await s.account.activate()
  const owner = (await s.account.status()).allowed.find((a) => a.id === emailDigest('owner@example.org'))
  await s.account.disallow(owner.id)
  await assert.rejects(s.account.rollback(), { code: 'not-allowed' })
  assert.equal(s.current(), 'second@example.org')
})

test('a rename that fails in the middle of a switch leaves the working folder where it was', async (t) => {
  let fail = false
  const s = stand(t, { rename: (from, to) => {
    if (fail && from.endsWith('.pending')) throw new Error('disk')
    renameSync(from, to)
  } })
  await signIn(s.account, 'second')
  fail = true
  await assert.rejects(s.account.activate())
  assert.equal(s.current(), 'owner@example.org')
})

test('a switch interrupted between two renames is repaired when the door starts', async (t) => {
  const s = stand(t)
  renameSync(s.profile, `${s.profile}.previous`)
  createClaudeAccount({ bin: s.bin, profile: s.profile, home: s.home, allowedFile: s.allowedFile, restart: async () => {}, healthy: async () => true }).close()
  assert.equal(s.current(), 'owner@example.org')
})

test('a stop before the bridge was confirmed is undone at the next start, in both directions', async (t) => {
  const s = stand(t)
  const reopen = () => createClaudeAccount({ bin: s.bin, profile: s.profile, home: s.home, allowedFile: s.allowedFile, restart: async () => {}, healthy: async () => true }).close()
  await signIn(s.account, 'second')
  await s.account.activate()
  assert.equal(existsSync(join(s.profile, '.switching')) || existsSync(join(`${s.profile}.previous`, '.switching')), false, 'a confirmed switch leaves no mark')
  // as if the stop came before the confirmation: the folder that was working still carries its mark
  writeFileSync(join(`${s.profile}.previous`, '.switching'), '')
  reopen()
  assert.equal(s.current(), 'owner@example.org')
  // stopped in the middle of a manual return: the working folder is under its temporary name
  writeFileSync(join(s.profile, '.switching'), '')
  renameSync(s.profile, `${s.profile}.swap`)
  reopen()
  assert.equal(s.current(), 'owner@example.org')
  assert.equal(existsSync(`${s.profile}.swap`), false)
  // marked but not yet moved (the stop came before the first rename): the spare account must not replace the working one
  writeFileSync(join(s.profile, '.switching'), '')
  reopen()
  reopen()
  assert.equal(s.current(), 'owner@example.org')
})

test('monitoring reports what systemd and the kernel say, and leaves out units that do not exist', async () => {
  const system = await readSystem({
    ask: async (unit) => (unit === 'jarvis-bridge' ? { LoadState: 'loaded', ActiveState: 'active', NRestarts: '2', ActiveEnterTimestampMonotonic: '50000000', MemoryCurrent: '1048576' }
      : unit === 'ollama' ? { LoadState: 'loaded', ActiveState: 'failed', NRestarts: '0', ActiveEnterTimestampMonotonic: '0', MemoryCurrent: '[not set]' } : { LoadState: 'not-found' }),
    meminfo: () => 'MemTotal:       1000 kB\nMemFree: 1 kB\nMemAvailable:    400 kB\n', disk: () => ({ blocks: 10, bavail: 4, bsize: 100 }), up: () => 150, load: () => [1.234, 1, 0.5],
  })
  assert.deepEqual(system.services.map((x) => [x.unit, x.state, x.restarts, x.upSeconds, x.memory]), [['jarvis-bridge', 'active', 2, 100, 1048576], ['ollama', 'failed', 0, null, null]])
  assert.deepEqual(system.machine, { upSeconds: 150, load: [1.23, 1, 0.5], memoryTotal: 1024000, memoryAvailable: 409600, diskTotal: 1000, diskFree: 400 })
})
