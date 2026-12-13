import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasScope, loadClients } from '../clients.mjs'

const now = Date.parse('2026-12-08T06:00:00Z')
const iso = (time) => new Date(time).toISOString()
const a = 'a'.repeat(43)
const b = 'b'.repeat(43)
const keyOf = (key) => ({ sha256: createHash('sha256').update(key).digest('hex'), createdAt: iso(now) })
const clientOf = (id, key) => ({ id, kind: 'internal', scopes: ['jobs:code'], keys: [keyOf(key)] })

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-clients-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'clients.json')
  const alpha = clientOf('alpha', a)
  const beta = clientOf('beta', b)
  function write() {
    writeFileSync(file + '.tmp', JSON.stringify({ clients: [alpha, beta] }), { mode: 0o640 })
    renameSync(file + '.tmp', file)
  }
  write()
  const registry = loadClients(file, { ownerUid: process.getuid() })
  const auth = (id, key, time = now) => registry.authenticate({ id, key, now: time })
  return { dir, file, alpha, beta, write, auth, registry }
}

test('keys belong to a client and failures are counted without logging credentials', (t) => {
  const { auth, registry } = fixture(t)
  const warn = t.mock.method(console, 'warn', () => {})
  const valid = auth('alpha', a)
  assert.equal(valid.ok, true)
  assert.equal(hasScope(valid.client, 'jobs:code'), true)
  assert.equal(hasScope(valid.client, 'workflows'), false)
  for (const key of [b, 'c'.repeat(43), 'short']) {
    assert.deepEqual(auth('alpha', key), { ok: false, reason: 'bad-key' })
  }
  assert.equal(warn.mock.callCount(), 1)
  assert.equal(JSON.stringify(warn.mock.calls[0].arguments).includes(b), false)
  assert.deepEqual(registry.failures(), [{ id: 'alpha', reason: 'bad-key', count: 3 }])
  assert.equal(auth('missing', a).reason, 'unknown')
  assert.equal(auth('alpha', b, now + 60_000).reason, 'bad-key')
  assert.equal(warn.mock.callCount(), 3)
})

test('registry replacement revokes and expires clients immediately', (t) => {
  const { auth, alpha, beta, write } = fixture(t)
  assert.equal(auth('alpha', a).ok, true)
  alpha.revoked = true
  beta.expiresAt = iso(now)
  write()
  assert.equal(auth('alpha', a).reason, 'revoked')
  assert.equal(auth('beta', b).reason, 'expired')
  alpha.revoked = false
  write()
  assert.equal(auth('alpha', a).ok, true)
})

test('the previous rotation key stops working at notAfter', (t) => {
  const { auth, alpha, write } = fixture(t)
  alpha.keys[0].notAfter = iso(now + 60_000)
  alpha.keys.push(keyOf(b))
  write()
  assert.equal(auth('alpha', a, now + 59_999).ok, true)
  assert.equal(auth('alpha', a, now + 60_000).reason, 'bad-key')
  assert.equal(auth('alpha', b, now + 60_000).ok, true)
})

test('minute and day limits are per client', (t) => {
  const { auth, alpha, write } = fixture(t)
  alpha.rate = { perMinute: 1, perDay: 2 }
  write()
  assert.equal(auth('alpha', a).ok, true)
  assert.equal(auth('alpha', a).reason, 'rate')
  assert.equal(auth('beta', b).ok, true)
  assert.equal(auth('alpha', a, now + 60_000).ok, true)
  assert.equal(auth('alpha', a, now + 120_000).reason, 'rate')
  assert.equal(auth('alpha', a, now + 86_400_000).ok, true)
})

test('unsafe owners, changed permissions, and missing registries fail closed', (t) => {
  const { auth, file } = fixture(t)
  const error = t.mock.method(console, 'error', () => {})
  assert.equal(auth('alpha', a).ok, true)
  assert.equal(loadClients(file, { ownerUid: process.getuid() + 1 }).authenticate({ id: 'alpha', key: a }).reason, 'no-registry')
  chmodSync(file, 0o660)
  assert.equal(auth('alpha', a).reason, 'no-registry')
  assert.equal(auth('alpha', a).reason, 'no-registry')
  rmSync(file)
  assert.equal(auth('alpha', a).reason, 'no-registry')
  assert.equal(error.mock.callCount(), 2)
})

const cli = fileURLToPath(new URL('../tools/jarvis-clients.mjs', import.meta.url))
const exec = promisify(execFile)
function runCLI(file, keys, ...args) {
  return exec(process.execPath, [cli, ...args, '--group', '0'], {
    env: { ...process.env, HUB_CLIENTS: file, HUB_CLIENT_KEYS: keys },
  })
}

test('CLI adds, rotates, and revokes a client on temporary paths', { skip: process.getuid() !== 0 }, async (t) => {
  const { dir } = fixture(t)
  const file = join(dir, 'cli.json')
  const keys = join(dir, 'keys')
  const path = join(keys, 'test.key')
  const registry = loadClients(file)
  const run = async (...args) => (await runCLI(file, keys, ...args)).stdout.trim()
  const auth = (key, at) => registry.authenticate({ id: 'test', key, now: at })
  const first = await run('add', 'test', '--kind', 'external', '--scopes', 'mcp:dot', '--act-for', 'dot', '--owner', '0')
  assert.equal(readFileSync(path, 'utf8').trim(), first)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(statSync(path).uid, 0)
  assert.equal(statSync(file).mode & 0o777, 0o640)
  assert.equal(auth(first).ok, true)
  const second = await run('rotate', 'test', '--grace-minutes', '10')
  assert.notEqual(first, second)
  assert.equal(readFileSync(path, 'utf8').trim(), second)
  const listed = JSON.parse(await run('list'))
  assert.equal(JSON.stringify(listed).includes('sha256'), false)
  assert.deepEqual(listed.clients[0].actFor, ['dot'])
  const cutoff = Date.parse(listed.clients[0].keys.find(key => key.notAfter).notAfter)
  assert.equal(auth(first, cutoff - 1).ok, true)
  assert.equal(auth(first, cutoff).reason, 'bad-key')
  assert.equal(auth(second).ok, true)
  await run('revoke', 'test')
  assert.equal(auth(second).reason, 'revoked')
  await run('unrevoke', 'test')
  assert.equal(auth(second).ok, true)
  await run('expire', 'test', '2020-01-01T00:00:00Z')
  assert.equal(auth(second).reason, 'expired')
})

test('legacy and keyed requests share the same rate budget and rechecks never lift revocation', t => {
  const { alpha, write, auth, registry } = fixture(t)
  alpha.rate = { perMinute: 2 }
  write()
  assert.equal(registry.legacyClient('alpha', now).id, 'alpha')
  assert.equal(auth('alpha', a).ok, true)
  assert.equal(registry.legacyClient('alpha', now), null)
  assert.equal(auth('alpha', a).reason, 'rate')
  assert.equal(registry.legacyClient('alpha', now, true).id, 'alpha')
  alpha.revoked = true
  write()
  assert.equal(registry.legacyClient('alpha', now, true), null)
})
