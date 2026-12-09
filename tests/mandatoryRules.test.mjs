import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { generateKeyPairSync } from 'node:crypto'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createMandatoryRules } from '../bridge/mandatoryRules.mjs'
import { RULE_READ_PROJECTS, acceptManifest, applicable, buildManifest, canonicalJSON, fingerprint, loadRules, ruleFields, signManifest, verifyManifest } from '../bridge/ruleManifest.mjs'

const seed = JSON.parse(readFileSync(new URL('../RULES.json', import.meta.url), 'utf8')).rules
const options = { projects: ['helpers', 'tech', 'jarvis'], inspect: (text) => ({ ok: !text.includes('secret=') }) }

function fixture(t) {
  const dir = mkdtempSync(join(process.cwd(), '.rules-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(join(dir, 'knowledge.db'))
  t.after(() => db.close())
  db.exec('PRAGMA user_version = 3')
  return { dir, db, store: createMandatoryRules(db, options) }
}

function keys() {
  return generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
}

test('import creates only drafts, guards text, and keeps UKB schema and immutable versions', (t) => {
  const { db, store } = fixture(t)
  assert.equal(store.importDrafts(seed).length, 11)
  assert.equal(store.importDrafts(seed).length, 11)
  assert.deepEqual(store.active(), [])
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
  assert.throws(() => store.importDrafts([{ ...seed[0], id: 21 }, { ...seed[0], id: 22, text: 'secret=redacted' }]), /content policy/)
  assert.equal(store.get(21, 1), undefined)
  assert.throws(() => store.importDrafts([{ ...seed[0], id: 21, audience: 'cluade' }]), /invalid rule audience/)
  assert.equal(store.get(21, 1), undefined)
  assert.throws(() => db.exec("UPDATE mandatory_rules SET text = 'changed' WHERE id = 1"), /transition/)
  assert.throws(() => db.exec('DELETE FROM mandatory_rules WHERE id = 1'), /immutable/)
  const row = store.get(1, 1)
  assert.throws(() => db.exec('INSERT OR REPLACE INTO mandatory_rules SELECT * FROM mandatory_rules WHERE id = 1'), /draft/)
  assert.equal(row.sha256, fingerprint(ruleFields(row)))
})

test('owner changes replace active versions atomically and never reactivate retired versions', (t) => {
  const { db, store } = fixture(t)
  store.importDrafts(seed)
  assert.equal(store.decide(1, 1, 'activate').record.approved_by, 'owner')
  store.propose({ ...seed[0], version: 2, text: 'Обновлённое правило.' }, 'claude')
  db.exec("CREATE TRIGGER test_fail BEFORE UPDATE ON mandatory_rules WHEN NEW.version = 2 BEGIN SELECT RAISE(ABORT, 'failure'); END")
  assert.throws(() => store.decide(1, 2, 'activate'), /failure/)
  assert.equal(store.get(1, 1).status, 'active')
  db.exec('DROP TRIGGER test_fail')
  assert.equal(store.decide(1, 2, 'activate').ok, true)
  assert.equal(store.get(1, 1).status, 'retired')
  assert.equal(store.decide(1, 1, 'activate').ok, false)
  assert.equal(store.decide(1, 2, 'retire').ok, true)
  assert.deepEqual(store.active(), [])
})

test('Ed25519 release history survives reload, supports rotation and rejects tampering, forks and rollback', (t) => {
  const { dir, store } = fixture(t)
  const first = keys()
  const rotated = keys()
  const pub = first.publicKey + rotated.publicKey
  store.importDrafts(seed)
  store.decide(1, 1, 'activate')
  const build = (prior) => buildManifest({ environment: 'stage', active: store.active(), prior })
  const a = build()
  const b = build(a)
  const c = build(b)
  const check = (manifest, key = first) => verifyManifest(signManifest(manifest, key.privateKey), pub, 'stage')
  const file = join(dir, 'accepted.json')
  acceptManifest(check(a), file)
  acceptManifest(check(c, rotated), file)
  assert.equal(acceptManifest(check(c, rotated), file).seq, 3)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).fingerprint, fingerprint(c))
  assert.throws(() => acceptManifest(check(a), file), /rollback/)
  assert.throws(() => acceptManifest(check({ ...c, createdAt: '2026-12-01T00:00:00.000Z' }), file), /history/)
  const fork = build(build({ ...b, createdAt: '2026-12-01T00:00:00.000Z' }))
  assert.throws(() => acceptManifest(check(fork), file), /history/)
  const signed = signManifest(c, rotated.privateKey)
  assert.throws(() => verifyManifest(signed, first.publicKey, 'stage'), /signature/)
  assert.throws(() => verifyManifest(signed, pub, 'jarvis'), /environment/)
  assert.throws(() => verifyManifest({ ...signed, manifest: { ...c, rules: [{ ...c.rules[0], text: 'tampered' }] } }, pub, 'stage'), /rule hash/)
  writeFileSync(file, '{}')
  assert.throws(() => acceptManifest(check(c), file), /state/)
  assert.equal(canonicalJSON({ b: 2, a: [1, { z: 3, x: 4 }] }), '{"a":[1,{"x":4,"z":3}],"b":2}')
})

test('rules use project rights and audience, apply the external filter, and record release deliveries', (t) => {
  const { dir, db, store } = fixture(t)
  store.importDrafts([...seed, { ...seed[0], id: 12, project: 'tech' }])
  for (const id of [1, 9, 12]) store.decide(id, 1, 'activate')
  const pair = keys()
  const manifest = buildManifest({ environment: 'jarvis', active: store.active() })
  const file = join(dir, 'manifest.json')
  const pub = join(dir, 'public.pem')
  writeFileSync(file, canonicalJSON(signManifest(manifest, pair.privateKey)))
  writeFileSync(pub, pair.publicKey)
  assert.throws(() => loadRules({}), /configure/)
  assert.throws(() => loadRules({ JARVIS_RULES_MODE: '' }), /required or off/)
  assert.equal(loadRules({ JARVIS_RULES_MODE: 'off' }).mode, 'off')
  const release = loadRules({ JARVIS_RULES_FILE: file, JARVIS_RULES_PUBKEY: pub, JARVIS_RULES_STATE: join(dir, 'state') })
  const policy = { canRead: (_, project) => project === 'helpers', dotVisible: () => false, redactDotRecord: () => 'redacted' }
  const dot = applicable(manifest, 'dot', 'tech', policy)
  assert.deepEqual(dot.rules, [])
  assert.deepEqual(dot.withheld.map((r) => r.id), [1])
  assert.deepEqual(applicable(manifest, 'chatgpt', 'tech', { ...policy, dotVisible: () => true }).rules.map((r) => r.text), ['redacted'])
  const { rules } = applicable(manifest, 'claude', 'jarvis', policy)
  const jarvis = { ...manifest.rules[0], project: 'jarvis' }
  assert.deepEqual(applicable({ rules: [jarvis] }, 'dot', 'jarvis', { ...policy, canRead: () => true }),
    { rules: [], withheld: [] })
  assert.deepEqual(applicable({ rules: [jarvis] }, 'codex', 'jarvis').rules, [jarvis])
  assert.deepEqual(rules.map((r) => r.id), [1, 9])
  const delivery = { ...release, executor: 'claude', project: 'jarvis', rules }
  const id = store.delivery(delivery)
  store.delivery(delivery, 'ok', id)
  const rows = db.prepare('SELECT seq, fingerprint, outcome, delivery_id FROM rule_deliveries ORDER BY id').all()
  assert.deepEqual(rows.map(Object.values), [[1, release.fingerprint, 'offered', null], [1, release.fingerprint, 'ok', id]])
})

test('shared executor project rights match the memory API', async () => {
  const { DEFAULT_PRINCIPALS } = await import('../bridge/memoryApi.mjs')
  assert.deepEqual(RULE_READ_PROJECTS, Object.fromEntries(
    DEFAULT_PRINCIPALS.filter(({ id }) => ['claude', 'codex', 'qwen', 'gpt', 'dot', 'chatgpt'].includes(id))
      .map(({ id, read }) => [id, read])))
})

function releaseFixture(t) {
  const { dir, db, store } = fixture(t)
  const env = {
    JARVIS_RULES_FILE: join(dir, 'manifest.json'), JARVIS_RULES_PUBKEY: join(dir, 'public.pem'),
    JARVIS_RULES_STATE: join(dir, 'state'), JARVIS_RULES_FLOOR: join(dir, 'floor.json'),
  }
  const pair = keys()
  const key = join(dir, 'private.pem')
  const input = join(dir, 'unsigned.json')
  writeFileSync(key, pair.privateKey, { mode: 0o400 })
  writeFileSync(env.JARVIS_RULES_PUBKEY, pair.publicKey)
  const cli = (...args) => new Promise((resolve, reject) => {
    const out = join(dir, 'cli.stdout')
    const err = join(dir, 'cli.stderr')
    const stdout = openSync(out, 'w')
    const stderr = openSync(err, 'w')
    try {
      const child = spawn(process.execPath, ['scripts/rules.mjs', ...args], { stdio: ['ignore', stdout, stderr] })
      child.on('error', reject)
      child.on('close', (status) => resolve({ status, stdout: readFileSync(out, 'utf8'), stderr: readFileSync(err, 'utf8') }))
    } finally {
      closeSync(stdout)
      closeSync(stderr)
    }
  })
  const build = (prior) => buildManifest({ environment: 'jarvis', active: store.active(), prior })
  const writeRelease = (manifest) => writeFileSync(env.JARVIS_RULES_FILE, canonicalJSON(signManifest(manifest, pair.privateKey)))
  const sign = (...args) => cli('sign', '--env', 'jarvis', '--db', join(dir, 'knowledge.db'), '--input', input, '--key', key, ...args)
  return { dir, db, store, env, input, cli, build, writeRelease, sign }
}

test('required mode accepts only sequence one without state or floor', (t) => {
  const { env, build, writeRelease } = releaseFixture(t)
  const first = build()
  writeRelease(first)
  assert.throws(() => loadRules(env), /floor missing/)
  delete env.JARVIS_RULES_FLOOR
  assert.equal(loadRules(env).seq, 1)
  rmSync(env.JARVIS_RULES_STATE)
  writeRelease(build(first))
  assert.throws(() => loadRules(env), /missing manifest state and floor/)
})

test('root-owned floor refuses rollback and forks after accepted state is deleted', { skip: process.getuid() !== 0 }, (t) => {
  const { env, build, writeRelease } = releaseFixture(t)
  const first = build()
  const second = build(first)
  writeFileSync(env.JARVIS_RULES_FLOOR, canonicalJSON({ seq: 1, hash: fingerprint(first) }), { mode: 0o644 })
  writeRelease(first)
  assert.equal(loadRules(env).seq, 1)
  writeFileSync(env.JARVIS_RULES_FLOOR, canonicalJSON({ seq: 2, hash: fingerprint(second) }), { mode: 0o644 })
  rmSync(env.JARVIS_RULES_STATE)
  assert.throws(() => loadRules(env), /rollback/)
  writeRelease(build({ ...second, createdAt: '2026-12-01T00:00:00.000Z' }))
  assert.throws(() => loadRules(env), /history/)
  writeRelease(build(second))
  assert.equal(loadRules(env).seq, 3)
})

test('signing requires exact input bytes, current active rules, and owner-approved fingerprint', async (t) => {
  const { db, store, input, build, sign } = releaseFixture(t)
  store.importDrafts(seed)
  store.decide(1, 1, 'activate')
  const manifest = build()
  writeFileSync(input, canonicalJSON(manifest) + '\n')
  assert.match((await sign()).stderr, /not owner-approved/)
  store.approveRelease(manifest)
  assert.throws(() => db.exec('DELETE FROM mandatory_release_approvals'), /immutable/)
  assert.equal((await sign()).status, 0)
  writeFileSync(input, JSON.stringify(manifest, null, 2))
  assert.match((await sign()).stderr, /input bytes/)
  writeFileSync(input, canonicalJSON({ ...manifest, createdAt: '2026-12-01T00:00:00.000Z' }) + '\n')
  assert.match((await sign()).stderr, /not owner-approved/)
  store.decide(1, 1, 'retire')
  writeFileSync(input, canonicalJSON(manifest) + '\n')
  assert.match((await sign()).stderr, /active rules do not match/)
  const empty = build()
  store.approveRelease(empty)
  writeFileSync(input, canonicalJSON(empty) + '\n')
  assert.match((await sign()).stderr, /empty manifest/)
  assert.equal((await sign('--allow-empty')).status, 0)
})

test('owner can activate and approve before publication and required mode picks up the first release', async (t) => {
  const { createMemoryOwnerHttp } = await import('../bridge/memoryOwner.mjs')
  const { dir, store, env, input, cli, sign } = releaseFixture(t)
  const origin = 'https://owner.test'
  const handle = createMemoryOwnerHttp({ rules: store, env, originAllowed: (value) => value === origin,
    verify: (req) => req.headers['x-jarvis-site'] === 'test' })
  async function post(path, body) {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      url: '/owner/memory/' + path, method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { origin, 'content-type': 'application/json', 'x-jarvis-site': 'test' },
    })
    let response
    await handle(req, { writeHead() {}, end(data) { response = JSON.parse(data) } })
    return response
  }
  assert.throws(() => loadRules(env), { code: 'ENOENT' })
  store.importDrafts(seed)
  const activation = { target: 'mandatory-rule', id: 1, version: 1, decision: 'activate' }
  const rule = await post('prepare', activation)
  assert.equal((await post('decide', { ...activation, confirmToken: rule.confirmToken })).ok, true)
  const approval = { target: 'mandatory-release', decision: 'approve' }
  const release = await post('prepare', approval)
  assert.equal(release.record.rules[0].id, 1)
  const decision = { ...approval, fingerprint: release.fingerprint, confirmToken: release.confirmToken }
  assert.equal((await post('decide', { ...decision, fingerprint: 'wrong' })).code, 'confirmation-mismatch')
  assert.equal((await post('decide', decision)).code, 'confirmation-required')
  const renewed = await post('prepare', approval)
  const approved = await post('decide', { ...approval, fingerprint: renewed.fingerprint, confirmToken: renewed.confirmToken })
  assert.equal(approved.ok, true)
  const exported = await cli('export', '--db', join(dir, 'knowledge.db'), '--env', 'jarvis',
    '--fingerprint', approved.fingerprint, '--out', input)
  assert.equal(exported.status, 0, exported.stderr)
  const signed = await sign()
  assert.equal(signed.status, 0, signed.stderr)
  await t.test('publish the floor before the manifest', { skip: process.getuid() !== 0 }, () => {
    writeFileSync(env.JARVIS_RULES_FLOOR, canonicalJSON({ seq: 1, hash: approved.fingerprint }), { mode: 0o644 })
    assert.throws(() => loadRules(env), { code: 'ENOENT' })
    writeFileSync(env.JARVIS_RULES_FILE, signed.stdout)
    assert.equal(loadRules(env).fingerprint, approved.fingerprint)
  })
})
