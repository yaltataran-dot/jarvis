import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// Codex audit 06.12.2026: the socket is shared with the helpers' user, so the roles bridge/claude/courier need the
// root-only caller secret; a header alone is a forgery. Runs a private copy of the hub (own socket and data).
const HERE = dirname(fileURLToPath(import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'hub-auth-'))
const token = randomBytes(24).toString('hex')
writeFileSync(join(dir, 'hash'), createHash('sha256').update(token).digest('hex'))
const socketPath = join(dir, 'hub.sock')
const env = { ...process.env, HUB_DATA: join(dir, 'data'), HUB_SOCKET: socketPath, HUB_CALLER_HASH: join(dir, 'hash') }
delete env.HUB_SOCKET_GROUP
const hub = spawn(process.execPath, [join(HERE, '..', 'server.mjs')], { env, stdio: 'ignore' })
for (let i = 0; i < 100 && !existsSync(socketPath); i++) await new Promise((r) => setTimeout(r, 100))
test.after(() => { hub.kill(); rmSync(dir, { recursive: true, force: true }) })

const call = (method, path, headers = {}, body) => new Promise((resolve, reject) => {
  const data = body ? Buffer.from(JSON.stringify(body)) : null
  const req = request({ socketPath, method, path, headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => {
    let t = ''
    res.on('data', (c) => (t += c))
    res.on('end', () => resolve({ status: res.statusCode, body: t ? JSON.parse(t) : null }))
  })
  req.on('error', reject)
  req.end(data)
})

test('bridge/claude/courier without the caller secret, or with a wrong one, are refused', async () => {
  for (const who of ['bridge', 'claude', 'courier']) {
    assert.equal((await call('GET', '/api/workflows/voice-inventory', { 'x-jarvis-client': who })).status, 403, who)
    assert.equal((await call('GET', '/api/workflows/voice-inventory', { 'x-jarvis-client': who, 'x-jarvis-hub-token': 'x'.repeat(48) })).status, 403, who)
  }
  assert.equal((await call('POST', '/api/workflows/send-pending', { 'x-jarvis-client': 'bridge' }, {})).status, 403)
})

test('with the secret the bridge is served; the page (ui) keeps its own, lesser access', async () => {
  const bridge = { 'x-jarvis-client': 'bridge', 'x-jarvis-hub-token': token }
  assert.equal((await call('GET', '/api/workflows/voice-inventory', bridge)).status, 200)
  assert.equal((await call('GET', '/api/agents', { 'x-jarvis-client': 'ui' })).status, 200)
  assert.equal((await call('GET', '/api/workflows/voice-inventory', { 'x-jarvis-client': 'ui' })).status, 403)
  // A half binding is refused, not read as «no binding».
  const half = await call('POST', '/api/workflows/send-pending', bridge, { id: 'j-20261206-000000' })
  assert.equal(half.status, 409)
  assert.equal(half.body.reason, 'changed')
})

test('bridge code requests require direct authenticated access and JARVIS scope', async () => {
  const bridge = { 'x-jarvis-client': 'bridge', 'x-jarvis-hub-token': token }
  const body = { type: 'code', scope: 'jarvis', task: 'Проверь проект JARVIS.' }
  for (const headers of [
    { 'x-jarvis-client': 'bridge' }, { 'x-jarvis-client': 'ui' },
    { ...bridge, 'x-forwarded-for': '127.0.0.1' }, { ...bridge, origin: 'https://jarvis.example.invalid' },
    { ...bridge, 'x-forwarded-for': '' }, { ...bridge, origin: '' },
  ]) {
    assert.equal((await call('POST', '/api/jobs', headers, body)).status, 403)
  }
  assert.equal((await call('POST', '/api/jobs', bridge, { ...body, scope: 'other' })).status, 400)
})

// Owner TZ 07.12.2026, §7: a listed or signed-in helper is not «available»; the verdict says what is proven.
test('every helper carries a verdict from facts (no job ever run → not «responding»)', async () => {
  const r = await call('GET', '/api/agents', { 'x-jarvis-client': 'ui' })
  assert.equal(r.status, 200)
  const allowed = new Set(['registered', 'connected', 'responding', 'busy', 'unavailable', 'limit', 'auth-error', 'integration-fault', 'unverified'])
  for (const a of r.body.agents) {
    assert.ok(allowed.has(a.verdict), `${a.id}: ${a.verdict}`)
    assert.equal(typeof a.verdictText, 'string')
    // A fresh hub has run nothing: no executor may be said to answer.
    if (a.role === 'executor') assert.notEqual(a.verdict, 'responding', a.id)
    assert.equal(a.lastRun, null)
  }
})

// Codex audit 07.12.2026: the memory pack sent with a voice task is not readable through the jobs API.
test('a GPT task keeps its memory pack out of job views; refs only from the bridge', async (t) => {
  const bridge = { 'x-jarvis-client': 'bridge', 'x-jarvis-hub-token': token }
  const pack = '\n\n---\nConfirmed records … SECRET-RECORD-TEXT'
  const r = await call('POST', '/api/jobs', bridge, { agent: 'gpt', type: 'text', task: 'тестовая задача', memoryRefs: ['skill#2', 'bad#x'], memoryPack: pack })
  // The hub refuses a task for a GPT that is not signed in on this machine: then this path cannot be exercised here
  // (it runs in full on the server, where GPT is signed in; the field rules are tested in jobMemory.test.mjs).
  if (r.status === 503) return t.skip('GPT is not signed in on this machine')
  assert.equal(r.status, 201, JSON.stringify(r.body))
  assert.deepEqual(r.body.memoryRefs, ['skill#2'])
  for (const who of [bridge, { 'x-jarvis-client': 'ui' }]) {
    const view = await call('GET', `/api/jobs/${r.body.id}`, who)
    assert.equal(view.status, 200)
    assert.equal(JSON.stringify(view.body).includes('SECRET-RECORD-TEXT'), false)
    assert.equal(view.body.task, 'тестовая задача')
  }
  const list = await call('GET', '/api/jobs?limit=50', { 'x-jarvis-client': 'ui' })
  assert.equal(JSON.stringify(list.body).includes('SECRET-RECORD-TEXT'), false)
  const ui = await call('POST', '/api/jobs', { 'x-jarvis-client': 'ui' }, { agent: 'gpt', type: 'text', task: 'задача со страницы', memoryRefs: ['skill#2'], memoryPack: pack })
  if (ui.status === 201) assert.equal(ui.body.memoryRefs, undefined, 'the page cannot attach memory refs')
})
