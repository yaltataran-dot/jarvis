import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, renameSync, readFileSync } from 'node:fs'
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
const key = randomBytes(32).toString('base64url')
const bridgeKey = randomBytes(32).toString('base64url')
const courierKey = randomBytes(32).toString('base64url')
const root = process.getuid() === 0
const hash = (value) => ({ sha256: createHash('sha256').update(value).digest('hex'), createdAt: new Date().toISOString() })
const registryPath = join(dir, 'clients.json')
const registryClients = [
  { id: 'ui', kind: 'internal', scopes: ['view', 'jobs:cancel', 'agents:resume'], keys: [hash(key)] },
  { id: 'claude', kind: 'internal', scopes: ['jobs:read', 'jobs:create', 'jobs:code', 'jobs:cancel', 'view'], keys: [] },
  { id: 'bridge', kind: 'internal', scopes: ['view', 'jobs:read', 'jobs:create', 'jobs:code', 'jobs:cancel', 'notices', 'workflows', 'agents:resume'], keys: [hash(bridgeKey)] },
  { id: 'courier', kind: 'internal', scopes: ['deliveries', 'reference:write'], keys: [hash(courierKey)] },
]
function writeRegistry() {
  writeFileSync(registryPath + '.tmp', JSON.stringify({ clients: registryClients }), { mode: 0o640 })
  renameSync(registryPath + '.tmp', registryPath)
}
writeRegistry()
const uiHeaders = { 'x-jarvis-client': 'ui', 'x-jarvis-key': key }
const bridgeHeaders = { 'x-jarvis-client': 'bridge', 'x-jarvis-hub-token': token }
const env = { ...process.env, HUB_DATA: join(dir, 'data'), HUB_SOCKET: socketPath,
  HUB_CALLER_HASH: join(dir, 'hash'), HUB_CLIENTS: registryPath, HUB_LEGACY_TOKEN: '1', HUB_RULES_MODE: 'off' }
delete env.HUB_SOCKET_GROUP
delete env.JARVIS_DOT_TOKEN
const startHub = (overrides = {}) => spawn(process.execPath, [join(HERE, '..', 'server.mjs')], {
  env: { ...env, ...overrides }, stdio: ['ignore', 'ignore', 'pipe'],
})
async function ready(hub, socket) {
  let errors = ''
  hub.stderr.on('data', chunk => { errors += chunk })
  for (let i = 0; i < 900; i++) {
    if (hub.exitCode !== null) throw new Error(`Hub exited during startup: ${errors}`)
    if (existsSync(socket)) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Hub did not create its socket: ${errors}`)
}
const hub = startHub()
test.before(() => ready(hub, socketPath))
test.after(() => { hub.kill(); rmSync(dir, { recursive: true, force: true }) })

const call = (method, path, headers = {}, body, socket = socketPath, beforeBody) => new Promise((resolve, reject) => {
  const data = body ? Buffer.from(JSON.stringify(body)) : null
  const req = request({ socketPath: socket, method, path, agent: false, headers: { ...headers, ...(beforeBody ? { expect: '100-continue' } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => {
    let t = ''
    res.on('data', (c) => (t += c))
    res.on('end', () => resolve({ status: res.statusCode, body: t && res.headers['content-type']?.startsWith('application/json') ? JSON.parse(t) : t || null }))
  })
  req.on('error', reject)
  if (beforeBody) {
    req.once('continue', () => {
      Promise.resolve().then(beforeBody).then(() => req.end(data), error => req.destroy(error))
    })
    req.flushHeaders()
  } else req.end(data)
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
  assert.equal((await call('GET', '/api/agents', { 'x-jarvis-client': 'ui' })).status, 403)
  assert.equal((await call('GET', '/api/agents', root ? uiHeaders : bridgeHeaders)).status, 200)
  assert.equal((await call('GET', '/api/workflows/voice-inventory', root ? uiHeaders : { 'x-jarvis-client': 'ui' })).status, 403)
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
  const r = await call('GET', '/api/agents', root ? uiHeaders : bridgeHeaders)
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
test('a GPT task keeps its memory pack out of job views and UI cannot attach refs', async (t) => {
  const bridge = { 'x-jarvis-client': 'bridge', 'x-jarvis-hub-token': token }
  const pack = '\n\n---\nConfirmed records … SECRET-RECORD-TEXT'
  const r = await call('POST', '/api/jobs', bridge, { agent: 'gpt', type: 'text', task: 'тестовая задача', project: 'tech', memoryRefs: ['skill#2', 'bad#x'], memoryPack: pack })
  // The hub refuses a task for a GPT that is not signed in on this machine: then this path cannot be exercised here
  // (it runs in full on the server, where GPT is signed in; the field rules are tested in jobMemory.test.mjs).
  if (r.status === 503) return t.skip('GPT is not signed in on this machine')
  assert.equal(r.status, 201, JSON.stringify(r.body))
  assert.deepEqual(r.body.memoryRefs, ['skill#2'])
  for (const who of [bridge, root ? uiHeaders : bridgeHeaders]) {
    const view = await call('GET', `/api/jobs/${r.body.id}`, who)
    assert.equal(view.status, 200)
    assert.equal(JSON.stringify(view.body).includes('SECRET-RECORD-TEXT'), false)
    assert.equal(view.body.task, 'тестовая задача')
  }
  const list = await call('GET', '/api/jobs?limit=50', root ? uiHeaders : bridgeHeaders)
  assert.equal(list.status, 200)
  assert.equal(JSON.stringify(list.body).includes('SECRET-RECORD-TEXT'), false)
  if (!root) return
  const ui = await call('POST', '/api/jobs', uiHeaders, { agent: 'gpt', type: 'text', task: 'задача со страницы', memoryRefs: ['skill#2'], memoryPack: pack })
  assert.equal(ui.status, 403)
})

test('only the bridge job detail exposes saved Dot proposals and all job views omit the pack', async () => {
  const data = join(dir, 'dot-result')
  const socket = join(dir, 'dot-result.sock')
  const id = 'j-20261208-000000'
  const task = 'Research task'
  const memoryPack = 'Private memory record'
  const proposals = [{ type: 'fact', project: 'tech', text: 'Verified finding', evidence: 'Observed in the test run' }]
  mkdirSync(data, { mode: 0o700 })
  writeFileSync(join(data, 'state.json'), JSON.stringify({ jobs: [{
    id, agent: 'dot', type: 'text', status: 'done', by: 'jarvis', task, memoryPack, proposals,
    items: [{ n: 1, status: 'done', text: 'Report' }],
  }] }))
  const second = startHub({ HUB_DATA: data, HUB_SOCKET: socket })
  try {
    await ready(second, socket)
    const detail = await call('GET', `/api/jobs/${id}`, bridgeHeaders, undefined, socket)
    assert.equal(detail.status, 200)
    assert.deepEqual(detail.body.proposals, proposals)
    assert.equal(detail.body.task, task)
    const page = await call('GET', `/api/jobs/${id}`, root ? uiHeaders : bridgeHeaders, undefined, socket)
    const list = await call('GET', '/api/jobs', bridgeHeaders, undefined, socket)
    assert.equal(page.status, 200)
    assert.equal(list.status, 200)
    assert.equal(Object.hasOwn(page.body, 'proposals'), false)
    assert.equal(list.body.jobs[0].id, id)
    assert.equal(Object.hasOwn(list.body.jobs[0], 'proposals'), false)
    for (const view of [detail.body, page.body, list.body.jobs[0]]) {
      assert.equal(Object.hasOwn(view, 'memoryPack'), false)
      assert.equal(Object.hasOwn(view, 'context'), false)
      assert.equal(JSON.stringify(view).includes(memoryPack), false)
    }
  } finally {
    if (second.exitCode === null) {
      second.kill()
      await once(second, 'exit')
    }
  }
})

test('the common legacy token cannot authenticate ui or override an invalid key', async () => {
  assert.equal((await call('GET', '/api/agents', { ...bridgeHeaders, 'x-jarvis-client': 'ui' })).status, 403)
  assert.equal((await call('GET', '/api/agents', { ...bridgeHeaders, 'x-jarvis-key': '' })).status, 403)
  const result = await call('GET', '/api/auth/failures', bridgeHeaders)
  assert.equal(result.status, 200)
  assert.ok(result.body.failures.some(({ id, count }) => id === (root ? 'ui' : '(unknown)') && count >= 1))
  assert.equal((await call('GET', '/api/auth/failures')).status, 403)
})

test('revoking a client in the registry also stops its legacy shared-token access', async () => {
  const entry = registryClients.find(c => c.id === 'courier')
  assert.equal((await call('GET', '/api/reference', { 'x-jarvis-client': 'courier', 'x-jarvis-hub-token': token })).status, 200)
  entry.revoked = true; writeRegistry()
  try {
    for (let i = 0; i < 30; i++) {
      if ((await call('GET', '/api/reference', { 'x-jarvis-client': 'courier', 'x-jarvis-hub-token': token })).status === 403) break
      await new Promise(r => setTimeout(r, 200))
    }
    assert.equal((await call('GET', '/api/reference', { 'x-jarvis-client': 'courier', 'x-jarvis-hub-token': token })).status, 403)
  } finally { delete entry.revoked; writeRegistry() }
})

test('the legacy caller token can be disabled', async () => {
  const socket = join(dir, 'no-legacy.sock')
  const second = startHub({ HUB_LEGACY_TOKEN: '0', HUB_SOCKET: socket, HUB_DATA: join(dir, 'no-legacy') })
  try {
    await ready(second, socket)
    assert.equal((await call('GET', '/api/agents', bridgeHeaders, undefined, socket)).status, 403)
    if (root) assert.equal((await call('GET', '/api/agents', uiHeaders, undefined, socket)).status, 200)
  } finally {
    if (second.exitCode === null) {
      second.kill()
      await once(second, 'exit')
    }
  }
})

function restrictScopes(t, id, scopes) {
  const entry = registryClients.find(client => client.id === id)
  const previous = entry.scopes
  t.after(() => { entry.scopes = previous; writeRegistry() })
  entry.scopes = scopes
  writeRegistry()
}

test('legacy grants follow registry changes under concurrent reads', { skip: !root }, async t => {
  const headers = { ...bridgeHeaders, 'x-jarvis-client': 'courier' }
  const burst = async status => {
    const responses = await Promise.all(Array.from({ length: 32 }, () => call('GET', '/api/reference', headers)))
    for (const response of responses) assert.equal(response.status, status)
  }
  await burst(200)
  restrictScopes(t, 'courier', ['deliveries', 'view'])
  await burst(403) // view exceeds the courier ceiling
  writeFileSync(registryPath, '{')
  await burst(403)
  writeRegistry()
  await burst(403)
})

test('a valid registry key still needs the required scope and role', { skip: !root }, async t => {
  restrictScopes(t, 'bridge', ['view'])
  restrictScopes(t, 'courier', ['deliveries'])
  const bridge = { 'x-jarvis-client': 'bridge', 'x-jarvis-key': bridgeKey }
  assert.equal((await call('GET', '/api/agents', bridge)).status, 200)
  assert.equal((await call('GET', '/api/workflows/voice-inventory', bridge)).status, 403)
  assert.equal((await call('POST', '/api/jobs', bridge, { type: 'code' })).status, 403)
  assert.equal((await call('GET', '/api/auth/failures', uiHeaders)).status, 403)
  const courier = { 'x-jarvis-client': 'courier', 'x-jarvis-key': courierKey }
  assert.equal((await call('DELETE', '/api/reference', courier)).status, 403)
  assert.equal((await call('GET', '/api/agents', { ...bridge, 'x-jarvis-client': 'claude' })).status, 403)
})

test('health is public and anonymous requests elsewhere get 403', async () => {
  assert.deepEqual(await call('GET', '/health', { 'x-jarvis-client': 'unknown' }), { status: 200, body: { ok: true } })
  for (const path of ['/', '/index.html', '/api/agents', '/api/jobs', '/api/reference', '/api/deliveries', '/jobs/j-20261208-000000/1.jpg']) {
    assert.equal((await call('GET', path)).status, 403, path)
  }
  assert.equal((await call('DELETE', '/api/reference')).status, 403)
})

test('job access and cancellation respect scopes and ownership', async t => {
  const data = join(dir, 'scopes')
  const socket = join(dir, 'scopes.sock')
  const privateId = 'j-20261208-000001'
  const deliveryId = 'j-20261208-000002'
  const noticeId = 'j-20261208-000003'
  const picture = { n: 1, status: 'done', jpg: true }
  for (const id of [privateId, deliveryId]) {
    const jobDir = join(data, 'jobs', id)
    mkdirSync(jobDir, { recursive: true })
    writeFileSync(join(jobDir, '1.jpg'), 'picture')
  }
  writeFileSync(join(data, 'state.json'), JSON.stringify({ jobs: [
    { id: privateId, type: 'images', by: 'claude', status: 'done', notify: true, items: [picture] },
    { id: deliveryId, type: 'images', by: 'jarvis', status: 'done', target: 'instagram-photo', items: [picture] },
    { id: noticeId, type: 'text', by: 'jarvis', status: 'waiting-confirmation', notify: true, items: [{ n: 1, status: 'waiting-confirmation' }],
      workflow: { confirmation: { code: '819765', effect: 'write', app: 'mail' } } },
  ] }))
  const second = startHub({ HUB_DATA: data, HUB_SOCKET: socket })
  const courier = { ...bridgeHeaders, 'x-jarvis-client': 'courier' }
  const claude = { ...bridgeHeaders, 'x-jarvis-client': 'claude' }
  const get = (path, headers) => call('GET', path, headers, undefined, socket)
  const post = (path, headers, body) => call('POST', path, headers, body, socket)
  try {
    await ready(second, socket)
    const detail = `/api/jobs/${privateId}`
    const privateFile = `/jobs/${privateId}/1.jpg`
    const deliveryFile = `/jobs/${deliveryId}/1.jpg`
    for (const path of [detail, detail + '/wait', privateFile]) {
      assert.equal((await get(path, bridgeHeaders)).status, 404, path)
    }
    for (const query of ['', '?active=1', '?pending=announce']) {
      const result = await get('/api/jobs' + query, bridgeHeaders)
      assert.equal(result.status, 200)
      assert.ok(result.body.jobs.every(job => job.id !== privateId))
    }
    assert.equal((await post(detail + '/cancel', bridgeHeaders)).status, 404)
    assert.equal((await post(`/api/jobs/${deliveryId}/cancel`, claude)).status, 404)
    assert.equal((await post(detail + '/cancel', claude)).status, 409)
    for (const path of ['/api/jobs', detail, detail + '/wait']) {
      assert.equal((await get(path, courier)).status, 403, path)
    }
    assert.equal((await post('/api/jobs', courier, { type: 'images' })).status, 403)
    assert.equal((await get('/api/reference', courier)).status, 200)
    const deliveries = await get('/api/deliveries', courier)
    assert.equal(deliveries.status, 200)
    assert.deepEqual(deliveries.body.items.map(item => item.jobId), [deliveryId])
    assert.equal((await get(deliveryFile, courier)).status, 200)
    assert.equal((await get(privateFile, courier)).status, 404)
    const queue = `/api/jobs/${deliveryId}/items/1/queue`
    const racing = await call('POST', queue, courier, { state: 'retry' }, socket, async () => {
      assert.equal((await post(queue, courier, { state: 'added' })).status, 200)
    })
    assert.equal(racing.status, 409)
    assert.equal(racing.body.queue.state, 'added')
    assert.equal((await get(deliveryFile, courier)).status, 404)
    if (root) {
      assert.equal((await get('/', uiHeaders)).status, 200)
      assert.equal((await post('/api/jobs', uiHeaders, { type: 'text' })).status, 403)
      assert.equal((await post(detail + '/cancel', uiHeaders)).status, 409)
      assert.equal((await get('/api/jobs?pending=announce', uiHeaders)).status, 403)
      const list = await get('/api/jobs', uiHeaders)
      assert.equal(list.status, 200)
      assert.ok(list.body.jobs.some(job => job.id === noticeId))
      assert.equal(JSON.stringify(list.body).includes('819765'), false)
      restrictScopes(t, 'bridge', ['view'])
      const limitedBridge = { 'x-jarvis-client': 'bridge', 'x-jarvis-key': bridgeKey }
      assert.equal((await post(`/api/jobs/${deliveryId}/cancel`, limitedBridge)).status, 403)
    }
  } finally {
    if (second.exitCode === null) {
      second.kill()
      await once(second, 'exit')
    }
  }
})

test('a key revoked while the request body is streaming cannot write', { skip: !root }, async () => {
  const courier = registryClients.find(client => client.id === 'courier')
  const headers = { 'x-jarvis-client': 'courier', 'x-jarvis-key': courierKey }
  writeRegistry()
  try {
    assert.equal((await call('DELETE', '/api/reference', headers)).status, 200)
    const result = await call('DELETE', '/api/reference', headers, {}, socketPath, () => {
      courier.revoked = true
      writeRegistry()
    })
    assert.equal(result.status, 403)
  } finally {
    delete courier.revoked
    writeRegistry()
  }
})

test('Dot MCP accepts the old gateway bearer and registry-authenticated delegation', async (t) => {
  const { createDot } = await import('../agents/dot.mjs')
  const data = mkdtempSync(join(tmpdir(), 'jarvis-dot-'))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const bearer = randomBytes(32).toString('hex')
  const dot = createDot({ data, socket: join(data, 'hub.sock'), token: bearer, log: () => {} })
  const ping = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }))
  const callDot = (headers, actsForDot, recheck) => {
    const req = { headers, method: 'POST', async *[Symbol.asyncIterator]() { yield ping } }
    return dot.handle(req, {}, (_, status) => status, () => {}, () => false, actsForDot, recheck)
  }
  assert.equal(dot.acceptsLegacy({ headers: { authorization: 'Bearer ' + bearer } }), true)
  assert.equal(await callDot({ authorization: 'Bearer ' + bearer }), 200)
  assert.equal(await callDot({ authorization: 'Bearer invalid' }), 401)
  assert.equal(await callDot({}), 401)
  assert.equal(await callDot({}, true), 200)
  assert.equal(await callDot({}, true, () => false), 403)
})

test('concurrent POSTs with the same request key create one job and survive restart', async () => {
  const data = join(dir, 'idempotency')
  const socket = join(dir, 'idempotency.sock')
  const overrides = { HUB_DATA: data, HUB_SOCKET: socket }
  let instance = startHub(overrides)
  const body = { type: 'images', agent: 'codex', theme: 'verification test',
    requestKey: 'queue-test.1', project: 'jarvis', priority: 2, deadlineAt: '2020-01-01T00:00:00.000Z' }
  const claude = { ...bridgeHeaders, 'x-jarvis-client': 'claude' }
  const submit = () => call('POST', '/api/jobs', claude, body, socket)
  try {
    await ready(instance, socket)
    const responses = await Promise.all([submit(), submit()])
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 201])
    const [first, second] = responses.map(r => r.body)
    assert.equal(first.id, second.id)
    assert.equal(first.project, 'jarvis')
    assert.equal(first.priority, 2)
    instance.kill()
    await once(instance, 'exit')
    rmSync(socket, { force: true })
    instance = startHub(overrides)
    await ready(instance, socket)
    const replay = await submit()
    assert.equal(replay.status, 200)
    assert.equal(replay.body.id, first.id)
    assert.equal(Object.hasOwn(replay.body, 'requestDigest'), false)
    const reordered = Object.fromEntries(Object.entries(body).reverse())
    assert.equal((await call('POST', '/api/jobs', claude, reordered, socket)).status, 200)
    for (const change of [{ project: 'tech' }, { theme: 'new task' }, { type: 'text' }]) {
      const conflict = await call('POST', '/api/jobs', claude, { ...body, ...change }, socket)
      assert.equal(conflict.status, 409)
      assert.equal(conflict.body.id, undefined)
    }
    const list = await call('GET', '/api/jobs', claude, undefined, socket)
    assert.equal(list.status, 200)
    assert.deepEqual(list.body.jobs.map(j => j.id), [first.id])
    assert.equal(list.body.jobs[0].note, 'Срок ожидания исполнителя истёк')
    assert.equal(list.body.jobs[0].attempts, 0)
  } finally {
    if (instance.exitCode === null) {
      instance.kill()
      await once(instance, 'exit')
    }
  }
})

test('startup reads a legacy running job and recovers its saved answer', async () => {
  const id = 'j-20261208-000004'
  const expiredId = 'j-20261208-000005'
  const inconsistentId = 'j-20261208-000006'
  const data = join(dir, 'recovery')
  const socket = join(dir, 'recovery.sock')
  const jobDir = join(data, 'jobs', id)
  mkdirSync(jobDir, { recursive: true })
  writeFileSync(join(jobDir, 'answer.md'), 'Recovered report')
  writeFileSync(join(data, 'state.json'), JSON.stringify({ jobs: [{
    id, agent: 'dot', type: 'text', status: 'running', by: 'jarvis', createdAt: '2026-12-08T00:00:00.000Z',
    dotReceipt: 'saved-receipt', items: [{ n: 1, status: 'running' }],
  }, {
    id: expiredId, agent: 'dot', type: 'text', status: 'queued', by: 'jarvis', notify: true,
    createdAt: '2020-01-01T00:00:00.000Z', items: [{ n: 1, status: 'queued' }],
  }, {
    id: inconsistentId, agent: 'chatgpt', type: 'text', status: 'queued', by: 'jarvis',
    createdAt: new Date().toISOString(), items: [{ n: 1, status: 'queued' }],
    lifecycle: { state: 'COMPLETED', seq: 4, attempt: 1, since: null, reason: null },
  }] }))
  const instance = startHub({ HUB_DATA: data, HUB_SOCKET: socket })
  try {
    await ready(instance, socket)
    const result = await call('GET', '/api/jobs/' + id, bridgeHeaders, undefined, socket)
    assert.equal(result.status, 200)
    assert.equal(result.body.status, 'done')
    assert.equal(result.body.phase, 'done')
    assert.equal(result.body.answer, 'Recovered report')
    assert.equal(result.body.project, 'tech')
    assert.equal(result.body.priority, 1)
    assert.equal(result.body.deadlineAt, '2026-12-08T06:00:00.000Z')
    const notice = await call('GET', '/api/jobs?pending=announce', bridgeHeaders, undefined, socket)
    assert.equal(notice.status, 200)
    assert.deepEqual(notice.body.jobs.map(j => j.id), [expiredId])
    assert.equal(notice.body.jobs[0].note, 'Срок ожидания исполнителя истёк')
    assert.equal(notice.body.jobs[0].lifecycle.state, 'TIMEOUT')
    const inconsistentPath = '/api/jobs/' + inconsistentId
    const cancel = await call('POST', inconsistentPath + '/cancel', bridgeHeaders, {}, socket)
    assert.equal(cancel.status, 409)
    const unchanged = await call('GET', inconsistentPath, bridgeHeaders, undefined, socket)
    assert.equal(unchanged.body.status, 'queued')
    assert.equal(unchanged.body.lifecycle.state, 'COMPLETED')
    const journal = readFileSync(join(data, 'job-transitions.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(journal.findLast(entry => entry.job === expiredId).to, 'TIMEOUT')
    const refusal = journal.findLast(entry => entry.job === inconsistentId)
    assert.deepEqual([refusal.event, refusal.from, refusal.to, refusal.seq],
      ['violation', 'COMPLETED', 'CANCELLED', 4])
  } finally {
    if (instance.exitCode === null) {
      instance.kill()
      await once(instance, 'exit')
    }
  }
})

test('a private GPT job keeps bridge backup memory in state through restart and out of job views', async () => {
  const data = join(dir, 'backup')
  const socket = join(dir, 'backup.sock')
  const stateFile = join(data, 'state.json')
  const overrides = { HUB_DATA: data, HUB_SOCKET: socket }
  mkdirSync(data, { recursive: true })
  writeFileSync(stateFile, JSON.stringify({ agents: { gpt: { hold: { kind: 'unauthorized', reason: 'Sign in required' } } } }))
  const backupMemoryPack = 'backup-only\u0007' + 'x'.repeat(2100)
  const backupMemoryRefs = ['bad#1', ...Array.from({ length: 11 }, (_, i) => `skill#${i + 1}`)]
  const body = { agent: 'gpt', type: 'text', task: 'Проверь мою почту', requestKey: 'backup.1',
    project: 'tech', priority: 2, notify: true, memoryPack: 'GPT-only', memoryRefs: ['lesson#42'],
    backupMemoryPack, backupMemoryRefs }
  const submit = () => call('POST', '/api/jobs', bridgeHeaders, body, socket)
  let instance = startHub(overrides)
  try {
    await ready(instance, socket)
    const created = await submit()
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const { id } = created.body
    for (const view of [created.body, (await call('GET', '/api/jobs/' + id, bridgeHeaders, undefined, socket)).body]) {
      assert.equal(view.agent, 'gpt')
      assert.equal(view.status, 'failed')
      assert.equal(view.note, 'Резервный исполнитель не имеет доступа.')
      assert.equal(view.tried[0].kind, 'access')
      assert.ok(view.tried[0].error)
      assert.equal(Object.hasOwn(view, 'backupMemoryRefs'), false)
      assert.equal(Object.hasOwn(view, 'backupMemoryPack'), false)
      assert.deepEqual(view.memoryRefs, ['lesson#42'])
    }
    const saved = () => JSON.parse(readFileSync(stateFile, 'utf8')).jobs.find(job => job.id === id)
    assert.deepEqual(saved().backupMemoryRefs, backupMemoryRefs.slice(1, 11))
    assert.equal(saved().backupMemoryPack, backupMemoryPack.replace('\u0007', ' ').slice(0, 2000))
    assert.equal(saved().memoryPack, 'GPT-only')
    const before = saved()
    instance.kill()
    await once(instance, 'exit')
    rmSync(socket, { force: true })
    instance = startHub(overrides)
    await ready(instance, socket)
    const replay = await submit()
    assert.equal(replay.status, 200)
    assert.equal(replay.body.id, id)
    assert.deepEqual(replay.body.tried, created.body.tried)
    assert.deepEqual(saved(), before)
    const list = await call('GET', '/api/jobs', bridgeHeaders, undefined, socket)
    assert.doesNotMatch(JSON.stringify(list.body), /backupMemory|backup-only|GPT-only/)
    const claude = { ...bridgeHeaders, 'x-jarvis-client': 'claude' }
    const other = await call('POST', '/api/jobs', claude, { ...body, requestKey: 'backup.2' }, socket)
    assert.equal(other.status, 201)
    const otherJob = JSON.parse(readFileSync(stateFile, 'utf8')).jobs.find(job => job.id === other.body.id)
    for (const field of ['memoryPack', 'memoryRefs', 'backupMemoryPack', 'backupMemoryRefs'])
      assert.equal(Object.hasOwn(otherJob, field), false)
  } finally {
    if (instance.exitCode === null) {
      instance.kill()
      await once(instance, 'exit')
    }
  }
})

test('ChatGPT is a pull-only text agent for bridge and Claude', async () => {
  const body = { type: 'text', agent: 'chatgpt', task: 'Summarize this for the owner', notify: true, project: 'tech',
    memoryRefs: ['lesson#42'], memoryPack: 'private memory', backupMemoryPack: 'private backup' }
  const created = await call('POST', '/api/jobs', bridgeHeaders, body)
  assert.equal(created.status, 201)
  const { id, createdAt, deadlineAt, status, phase, agent, notify } = created.body
  assert.deepEqual({ status, phase, agent, notify }, { status: 'queued', phase: 'queued', agent: 'chatgpt', notify: true })
  assert.equal(Date.parse(deadlineAt) - Date.parse(createdAt), 86_400_000)
  const saved = JSON.parse(readFileSync(join(env.HUB_DATA, 'state.json'))).jobs.find(j => j.id === id)
  for (const field of ['memoryRefs', 'memoryPack', 'backupMemoryPack']) assert.equal(Object.hasOwn(saved, field), false)
  const agents = await call('GET', '/api/agents', bridgeHeaders)
  const chatgpt = agents.body.agents.find(a => a.id === agent)
  assert.equal(chatgpt.queued, 1)
  assert.equal(chatgpt.routable, false)
  assert.equal(chatgpt.verdictText, 'ждёт, пока ChatGPT сам заберёт задание')
  assert.equal((await call('POST', '/api/jobs/' + id + '/cancel', bridgeHeaders, {})).body.status, 'cancelled')
  const claude = { ...bridgeHeaders, 'x-jarvis-client': 'claude' }
  const other = await call('POST', '/api/jobs', claude, body)
  assert.equal(other.status, 201)
  assert.equal((await call('POST', '/api/jobs/' + other.body.id + '/cancel', claude, {})).body.status, 'cancelled')
  assert.equal((await call('POST', '/api/jobs', bridgeHeaders, { ...body, type: 'images' })).status, 400)
  assert.equal((await call('GET', '/api/inbox', bridgeHeaders)).status, 403)
})

test('coordinator routes require jobs:read and return bounded, visible metadata', { skip: !root }, async t => {
  const gatewayKey = randomBytes(32).toString('base64url')
  const claudeKey = randomBytes(32).toString('base64url')
  const client = { id: 'chatgpt-gateway', kind: 'external', scopes: ['jobs:read'], keys: [hash(gatewayKey)] }
  const gateway = { 'x-jarvis-client': client.id, 'x-jarvis-key': gatewayKey }
  const claude = { 'x-jarvis-client': 'claude', 'x-jarvis-key': claudeKey }
  const legacyClaude = { ...bridgeHeaders, 'x-jarvis-client': 'claude' }
  const keyedBridge = { 'x-jarvis-client': 'bridge', 'x-jarvis-key': bridgeKey }
  const data = join(dir, 'coordinator')
  const socket = join(dir, 'coordinator.sock')
  mkdirSync(data)
  const planted = 'canary-text'
  const since = new Date(Date.now() - 10 * 60_000).toISOString()
  const expiresAt = new Date(Date.now() + 2 * 60_000).toISOString()
  const states = {
    CREATED: 'created', QUEUED: 'queued', CLAIMED: 'running', RUNNING: 'running', PAUSED: 'queued',
    RETRY: 'queued', REVIEW: 'waiting-confirmation', COMPLETED: 'done', FAILED: 'failed',
    CANCELLED: 'cancelled', TIMEOUT: 'expired',
  }
  const makeJob = (state, i, own = true) => ({
    id: 'j-20261208-' + i.toString(16).padStart(6, '0'), by: own ? client.id : 'jarvis',
    agent: 'chatgpt', type: 'text', status: states[state], createdAt: since, task: planted,
    deadlineAt: states[state] === 'queued' ? expiresAt : since,
    items: [{ n: 1, status: states[state], text: planted }],
    lifecycle: { state, attempt: state === 'RETRY' ? 2 : 1, since, seq: 105 },
    ...(['CLAIMED', 'RUNNING'].includes(state) ? {
      lease: { holder: client.id, expiresAt, renewedAt: since }, inboxClaim: planted,
    } : {}),
  })
  const jobs = Object.keys(states).map((state, i) => makeJob(state, i))
  const running = jobs.find(job => job.lifecycle.state === 'RUNNING')
  const foreign = makeJob('RUNNING', 999, false)
  const reviews = Array.from({ length: 105 }, (_, i) => makeJob('REVIEW', 100 + i))
  const codeReview = { ...makeJob('REVIEW', 998, false), by: 'claude', type: 'code', agent: 'codex',
    status: 'interrupted', items: [{ n: 1, status: 'interrupted' }] }
  const failures = Array.from({ length: 225 }, (_, i) => makeJob('FAILED', 300 + i))
  const completed = jobs.find(job => job.lifecycle.state === 'COMPLETED')
  writeFileSync(join(data, 'state.json'), JSON.stringify({ jobs: [...jobs, foreign, codeReview, ...reviews, ...failures],
    workflowWrites: { receipt: { jobId: completed.id, status: 'started' } },
  }))
  const journal = [...jobs, codeReview, ...failures].flatMap(job => {
    const count = job === running ? 105 : 1
    return Array.from({ length: count }, (_, i) => ({
      event: 'migration', job: job.id, seq: 106 - count + i, to: job.lifecycle.state, from: null, at: since,
      rules: { seq: 1, text: planted }, error: job.lifecycle.state === 'FAILED' ? planted : null,
      intermediate: { note: planted, length: 14, sha256: 'a'.repeat(64) },
    }))
  })
  for (const job of [running, foreign]) journal.push({
    event: 'intermediate', job: job.id, seq: 105, at: since, intermediate: { length: 14, sha256: 'a'.repeat(64) },
  })
  const orphanId = 'j-20261208-abcdef'
  mkdirSync(join(data, 'jobs', orphanId, 'work'), { recursive: true })
  writeFileSync(join(data, 'jobs', orphanId, 'work', 'file.txt'), 'staged')
  journal.push({ event: 'created', job: orphanId, seq: 1, to: 'CREATED', at: since })
  const archivedOrphans = Array.from({ length: 124 }, (_, i) => ({
    event: 'migration', job: makeJob('FAILED', 2000 + i).id, seq: 1,
    to: ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT'][i % 4], at: since,
  }))
  journal.push(...archivedOrphans)
  const journalPath = join(data, 'job-transitions.jsonl')
  writeFileSync(journalPath, journal.map(entry => JSON.stringify(entry) + '\n').join('') + 'invalid\n')
  const clients = join(data, 'clients.json')
  writeFileSync(clients, JSON.stringify({ clients: [
    ...registryClients.filter(entry => entry.id !== 'claude').map(entry => entry.id === 'bridge' ? { ...entry, scopes: ['jobs:read', 'jobs:code', 'graphs:control'] } : entry),
    client, { id: 'claude', kind: 'internal', scopes: ['jobs:read', 'jobs:cancel', 'graphs:control'], keys: [hash(claudeKey)] },
  ] }), { mode: 0o640 })
  const instance = startHub({ HUB_DATA: data, HUB_SOCKET: socket, HUB_CLIENTS: clients })
  t.after(() => instance.kill())
  await ready(instance, socket)
  const api = (path, headers = gateway) => call('GET', path, headers, undefined, socket)
  const path = '/api/jobs/' + running.id + '/history'
  for (const endpoint of ['/api/overview', path]) {
    assert.equal((await api(endpoint, uiHeaders)).status, 403)
    assert.equal((await api(endpoint, {})).status, 403)
  }
  const overview = await api('/api/overview')
  assert.equal(overview.status, 200)
  assert.equal(overview.body.orphansArchived, 0)
  assert.ok(overview.body.warnings.some(warning => warning.includes('corrupt lifecycle journal')))
  assert.ok(!overview.body.needsOwner.some(row => row.job === orphanId))
  for (const headers of [legacyClaude, bridgeHeaders, keyedBridge]) {
    const response = await api('/api/overview', headers)
    assert.equal(response.status, 200)
    assert.equal(response.body.orphansArchived, 0)
    assert.ok(!JSON.stringify(response.body).includes(orphanId))
  }
  const ownerOverview = await api('/api/overview', claude)
  assert.equal(ownerOverview.status, 200)
  assert.equal(ownerOverview.body.orphansArchived, archivedOrphans.length)
  assert.deepEqual(ownerOverview.body.needsOwner.filter(row => row.reason === 'orphan'),
    [{ job: orphanId, reason: 'orphan' }])
  assert.ok(ownerOverview.body.needsOwner.some(row => row.job === orphanId && row.reason === 'orphan'))
  assert.ok(readFileSync(journalPath, 'utf8').includes('"event":"orphan"'))
  const { at, rules, counts, active, agents, stuck, overdue, attempts, errors, intermediate, needsOwner } = overview.body
  assert(Number.isFinite(Date.parse(at)))
  assert.deepEqual(Object.keys(rules), ['mode', 'seq'])
  assert.deepEqual(counts.byState, {
    CREATED: 1, QUEUED: 2, CLAIMED: 1, RUNNING: 1, PAUSED: 1, RETRY: 0,
    REVIEW: 106, COMPLETED: 1, FAILED: 226, CANCELLED: 1, TIMEOUT: 1,
  })
  assert.deepEqual(Object.keys(active[0]), ['id', 'agent', 'type', 'project', 'state', 'attempt', 'since', 'leaseExpiresAt', 'executor'])
  assert.equal(active.length, 2)
  assert(agents.every(agent => Array.isArray(agent.activeJobs) && typeof agent.busy === 'boolean' &&
    typeof agent.free === 'boolean' && Object.hasOwn(agent, 'hold')))
  assert(stuck.some(job => job.id === running.id))
  assert.equal(overdue.length, 100)
  assert.equal(attempts.jobsWithRetries.length, 1)
  assert.equal(attempts.max, 3)
  assert.equal(errors.length, 20)
  const recentFailures = new Set(failures.slice(-200).map(job => job.id))
  assert.ok(errors.every(error => recentFailures.has(error.job)))
  assert.equal(needsOwner.length, 100)
  assert.ok(ownerOverview.body.needsOwner.some(row => row.job === completed.id && row.reason === 'write-without-result'), JSON.stringify(ownerOverview.body.needsOwner.filter(row => row.job === completed.id)))
  assert.deepEqual(intermediate.map(result => result.job), [running.id])
  assert.equal(intermediate[0].length, 14)
  assert(intermediate[0].note.length > 0 && intermediate[0].note.length <= 200)
  assert(!JSON.stringify(overview.body).includes(foreign.id))
  const history = await api(path)
  assert.equal(history.status, 200)
  assert.deepEqual(history.body.transitions.map(entry => entry.seq), Array.from({ length: 100 }, (_, i) => i + 6))
  const failedHistory = await api('/api/jobs/' + failures[0].id + '/history')
  assert.equal(failedHistory.status, 200)
  assert.equal(failedHistory.body.transitions[0].error, 'Execution failed')
  assert.equal((await api('/api/jobs/' + foreign.id + '/history')).status, 404)
  for (const body of [overview.body, history.body, failedHistory.body]) {
    assert.doesNotMatch(JSON.stringify(body), /"task"|"answer"|planted-private-coordinator-text/)
  }
  const cancel = headers => call('POST', '/api/jobs/' + codeReview.id + '/cancel', headers, {}, socket)
  assert.equal((await cancel(legacyClaude)).status, 403)
  const cancelled = await cancel(claude)
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.body.lifecycle.state, 'CANCELLED')
  assert.equal(cancelled.body.items[0].status, 'cancelled')
  assert.ok(readFileSync(journalPath, 'utf8').trim().split('\n').filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line)).some(entry => entry.job === codeReview.id && entry.to === 'CANCELLED' && entry.actor === 'claude'))
  assert.equal((await cancel(claude)).status, 409)
})

test('gateway inbox claims and results are atomic, durable, scoped and announceable', { skip: !root }, async () => {
  const gatewayKey = randomBytes(32).toString('base64url')
  registryClients.push({ id: 'chatgpt-gateway', kind: 'external', scopes: ['inbox', 'jobs:research', 'jobs:read'], keys: [hash(gatewayKey)] })
  writeRegistry()
  const gateway = { 'x-jarvis-client': 'chatgpt-gateway', 'x-jarvis-key': gatewayKey }
  const data = join(dir, 'inbox')
  const socket = join(dir, 'inbox.sock')
  const stateFile = join(data, 'state.json')
  const journal = join(data, 'job-transitions.jsonl')
  const history = id => readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.job === id && entry.event !== 'shutdown')
  const foreignId = 'j-20261208-000031'
  const ownId = 'j-20261208-000032'
  const createdAt = new Date().toISOString()
  const researchJobs = Array.from({ length: 19 }, (_, i) => ({
    id: i === 0 ? ownId : 'j-20261208-1' + String(i).padStart(5, '0'), createdAt, status: 'done',
    by: 'chatgpt-gateway', agent: 'gpt', type: 'text', items: [{ n: 1, status: 'done' }],
    ...(i === 0 ? { requestKey: 'earlier', requestClient: 'chatgpt-gateway' } : {}),
  }))
  const profile = join(data, 'profile')
  const bin = join(data, 'codex')
  mkdirSync(join(profile, 'home'), { recursive: true })
  writeFileSync(join(profile, 'home', 'auth.json'), '{}')
  writeFileSync(bin, '#!/bin/sh\nif [ "$1" = login ]; then echo "Logged in using ChatGPT"; fi\n', { mode: 0o700 })
  writeFileSync(stateFile, JSON.stringify({ jobs: [...researchJobs, {
    id: foreignId, createdAt, status: 'done', by: 'jarvis', agent: 'gpt', type: 'text', items: [{ n: 1, status: 'done' }],
  }] }))
  let instance
  async function stop() {
    if (instance?.exitCode === null) {
      instance.kill()
      await once(instance, 'exit')
    }
  }
  async function start() {
    instance = startHub({ HUB_DATA: data, HUB_SOCKET: socket, CODEX_AGENT_DIR: profile, CODEX_BIN: bin })
    await ready(instance, socket)
  }
  const api = (method, path, headers = gateway, body) => call(method, path, headers, body, socket)
  const task = 'Compare public research methods'
  try {
    await start()
    const research = { type: 'text', research: 'standard', task }
    for (const extra of [{ agent: 'gpt' }, { type: 'code' }, { code: true }, { images: [] }, { workflow: {} },
      { memoryPack: 'private' }, { notify: true }, { research: 'monitoring' }, { task: 'Review my inbox' }]) {
      assert.equal((await api('POST', '/api/jobs', gateway, { ...research, ...extra })).status, 403)
    }
    const unavailable = await api('POST', '/api/jobs', gateway, { ...research, research: 'deep' })
    assert.equal(unavailable.status, 503)
    assert.equal((await api('GET', '/api/jobs')).body.jobs.length, 19)
    await stop()
    const snapshot = JSON.parse(readFileSync(stateFile))
    snapshot.jobs.push({ ...researchJobs[1], id: 'j-20261208-000033' })
    writeFileSync(stateFile, JSON.stringify(snapshot))
    await start()
    assert.equal((await api('POST', '/api/jobs', gateway, research)).status, 429)
    assert.equal((await api('POST', '/api/jobs', gateway, { ...research, requestKey: 'earlier' })).body.id, ownId)
    assert.equal((await api('GET', '/api/jobs')).body.jobs.length, 20)
    assert.equal((await api('GET', '/api/jobs/' + ownId)).status, 200)
    for (const suffix of ['', '/wait']) assert.equal((await api('GET', '/api/jobs/' + foreignId + suffix)).status, 404)
    assert.equal((await api('GET', '/api/agents')).status, 403)

    const submit = headers => api('POST', '/api/jobs', headers, { type: 'text', agent: 'chatgpt', task, notify: true })
    const claude = { ...bridgeHeaders, 'x-jarvis-client': 'claude' }
    for (const field of ['lifecycle', 'state', 'lease', 'transition', 'status']) {
      const rejected = await api('POST', '/api/jobs', claude, { type: 'text', agent: 'chatgpt', task, [field]: 'running' })
      assert.equal(rejected.status, 400, field)
    }
    const beforeCreate = JSON.parse(readFileSync(stateFile)).jobs.map(saved => saved.id)
    renameSync(journal, journal + '.backup')
    mkdirSync(journal)
    try {
      assert.equal((await submit(claude)).status, 503)
      assert.deepEqual(JSON.parse(readFileSync(stateFile)).jobs.map(saved => saved.id), beforeCreate)
    } finally {
      rmSync(journal, { recursive: true })
      renameSync(journal + '.backup', journal)
    }
    const { body: job } = await submit(claude)
    assert.equal(job.lifecycle.state, 'QUEUED')
    const path = '/api/inbox/' + job.id
    assert.deepEqual((await api('GET', '/api/inbox')).body.jobs, [
      // the task text is delivered only by claim, together with the mandatory rules block (5.1 audit)
      { id: job.id, createdAt: job.createdAt, deadlineAt: job.deadlineAt },
    ])
    assert.equal((await api('GET', '/api/jobs/' + job.id)).status, 404)
    const action = (suffix, body) => api('POST', path + '/' + suffix, gateway, body)
    const claims = await Promise.all([action('claim', {}), action('claim', {})])
    const winner = claims.find(r => r.body.claimed)
    assert.deepEqual(claims.find(r => !r.body.claimed).body, { claimed: false })
    assert.equal(winner.body.task, task)
    assert.equal((await api('GET', '/api/jobs/' + job.id, claude)).body.lifecycle.state, 'CLAIMED')
    assert.deepEqual((await api('GET', '/api/inbox')).body.jobs, [])
    await stop()
    await start()
    assert.deepEqual((await action('claim', {})).body, { claimed: false })
    const proposal = { type: 'fact', project: 'tech', text: 'Public sources agree', evidence: 'Public catalogue' }
    const result = { claim: winner.body.claim, outcome: 'done', report: 'A finished report.', proposals: [proposal] }
    for (const invalid of [{ report: '' }, { report: 'x'.repeat(40001) }, { outcome: 'running' },
      { proposals: [proposal, proposal, proposal, proposal] }, { proposals: [{ ...proposal, extra: true }] }]) {
      assert.equal((await action('result', { ...result, ...invalid })).status, 400)
    }
    const beforeResult = readFileSync(stateFile)
    assert.equal((await action('result', { ...result, claim: 'wrong' })).status, 404)
    assert.equal((await api('POST', '/api/inbox/' + foreignId + '/result', gateway, result)).status, 404)
    assert.equal((await action('result', result)).status, 200)
    assert.equal(readFileSync(join(data, 'jobs', job.id, 'answer.md'), 'utf8'), result.report)
    assert.equal((await api('GET', '/api/jobs/' + job.id, claude)).body.lifecycle.state, 'COMPLETED')
    const entries = history(job.id)
    assert.deepEqual(entries.map(entry => entry.to), ['CREATED', 'QUEUED', 'CLAIMED', 'RUNNING', 'COMPLETED'])
    assert(entries.every(entry => Object.hasOwn(entry.rules, 'seq') && Object.hasOwn(entry.rules, 'fingerprint')))
    assert.equal(entries.at(-1).intermediate.length, Buffer.byteLength(result.report))
    assert(!readFileSync(journal, 'utf8').includes(result.report))
    assert.equal(history(ownId).filter(entry => entry.reason === 'migration').length, 1)
    const notices = (await api('GET', '/api/jobs?pending=announce', bridgeHeaders)).body.jobs
    assert.equal(notices[0].id, job.id)
    assert.equal(notices[0].summary, result.report)
    assert.equal(notices[0].announcedAt, null)
    // Simulate SIGKILL after COMPLETED was fsynced and before the snapshot rename.
    instance.kill('SIGKILL')
    await once(instance, 'exit')
    rmSync(socket, { force: true })
    const pending = JSON.parse(beforeResult)
    const delivery = { delivery: 'inbox-recovery-fixture', job: job.id, channel: 'inbox', executor: 'chatgpt' }
    pending.jobs.find(saved => saved.id === job.id).ruleDeliveries = {
      inbox: { id: delivery.delivery, state: 'planned' },
    }
    const deliveryJournal = join(data, 'rule-deliveries.jsonl')
    writeFileSync(deliveryJournal, [
      { ...delivery, event: 'delivery' }, { ...delivery, event: 'outcome', outcome: 'orphan-recovered' },
    ].map(entry => JSON.stringify(entry) + '\n').join(''))
    writeFileSync(stateFile, JSON.stringify(pending))
    await start()
    assert.equal((await api('GET', '/api/jobs/' + job.id, claude)).body.lifecycle.state, 'CLAIMED')
    assert.equal(history(job.id).at(-1).event, 'diverged')
    assert.deepEqual((await action('claim', {})).body, { claimed: false })
    assert.deepEqual(await action('result', result), { status: 200, body: { accepted: true } })
    const completed = JSON.parse(readFileSync(stateFile)).jobs.find(saved => saved.id === job.id)
    assert.deepEqual(completed.proposals, [proposal])
    assert.ok(completed.inboxReceipt)
    await stop()
    await start()
    assert.equal((await action('result', result)).status, 200)
    assert.equal((await action('result', { ...result, report: 'Changed' })).status, 409)
    assert.deepEqual(readFileSync(deliveryJournal, 'utf8').trim().split('\n').map(JSON.parse)
      .filter(entry => entry.event === 'outcome').map(entry => entry.outcome), ['orphan-recovered', 'done'])

    const { body: cancelled } = await submit(bridgeHeaders)
    const cancelPath = '/api/inbox/' + cancelled.id
    const { body: { claim } } = await api('POST', cancelPath + '/claim', gateway, {})
    assert.equal((await api('POST', '/api/jobs/' + cancelled.id + '/cancel', bridgeHeaders, {})).body.status, 'cancelled')
    assert.equal(history(cancelled.id).at(-1).to, 'CANCELLED')
    assert.equal((await api('POST', cancelPath + '/result', gateway, { ...result, claim })).status, 404)

    const { body: leased } = await submit(bridgeHeaders)
    const leasePath = '/api/inbox/' + leased.id
    const { body: oldClaim } = await api('POST', leasePath + '/claim', gateway, {})
    await stop()
    const saved = JSON.parse(readFileSync(stateFile))
    saved.jobs.find(j => j.id === leased.id).acceptedAt = new Date(Date.now() - 3_600_000).toISOString()
    writeFileSync(stateFile, JSON.stringify(saved))
    await start()
    assert.equal((await api('GET', '/api/inbox')).body.jobs[0].id, leased.id)
    assert.equal((await api('POST', leasePath + '/result', gateway, { ...result, claim: oldClaim.claim })).status, 404)
    const { body: newClaim } = await api('POST', leasePath + '/claim', gateway, {})
    assert.notEqual(newClaim.claim, oldClaim.claim)
    assert.equal((await api('POST', leasePath + '/result', gateway, { ...result, claim: newClaim.claim, outcome: 'failed' })).status, 200)
    assert.equal((await api('GET', '/api/jobs/' + leased.id, bridgeHeaders)).body.status, 'failed')
    assert.deepEqual(history(leased.id).slice(-5).map(entry => entry.to),
      ['RETRY', 'QUEUED', 'CLAIMED', 'RUNNING', 'FAILED'])

    const blocked = (await submit(bridgeHeaders)).body
    renameSync(journal, journal + '.saved')
    mkdirSync(journal)
    try {
      const action = await api('POST', '/api/inbox/' + blocked.id + '/claim', gateway, {})
      assert.equal(action.body.claimed, false)
      assert.ok(action.body.reason)
      const { body: view } = await api('GET', '/api/jobs/' + blocked.id, bridgeHeaders)
      assert.equal(view.status, 'queued')
      assert.equal(view.lifecycle.reason, action.body.reason)
    } finally {
      rmSync(journal, { recursive: true })
      renameSync(journal + '.saved', journal)
    }
    assert.equal((await api('POST', '/api/inbox/' + blocked.id + '/claim', gateway, {})).body.claimed, true)
  } finally {
    await stop()
    registryClients.pop()
    writeRegistry()
  }
})

test('startup preserves invalid and unreadable snapshots unless empty recovery is enabled', async t => {
  const data = join(dir, 'invalid-state')
  mkdirSync(data)
  const stateFile = join(data, 'state.json')
  const socket = join(data, 'hub.sock')
  const launch = extra => startHub({ HUB_DATA: data, HUB_SOCKET: socket, HUB_ALLOW_EMPTY_STATE: '0', ...extra })
  async function refused() {
    const instance = launch()
    let errors = ''
    instance.stderr.on('data', chunk => { errors += chunk })
    const [code] = await once(instance, 'close')
    assert.notEqual(code, 0)
    assert.match(errors, /Cannot load state\.json/)
    assert.equal(existsSync(socket), false)
  }
  mkdirSync(stateFile)
  await refused()
  assert.equal(existsSync(stateFile), true)
  rmSync(stateFile, { recursive: true })
  for (const invalid of ['{"jobs":', '{"jobs":null}']) {
    writeFileSync(stateFile, invalid)
    await refused()
    assert.equal(readFileSync(stateFile, 'utf8'), invalid)
  }
  const instance = launch({ HUB_ALLOW_EMPTY_STATE: '1' })
  t.after(async () => {
    if (instance.exitCode === null) {
      instance.kill()
      await once(instance, 'exit')
    }
  })
  await ready(instance, socket)
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).jobs, [])
})
