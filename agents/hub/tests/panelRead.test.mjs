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

// The panel's read-only key: two reads of helpers and jobs, nothing else. Runs a private copy of the hub.
const HERE = dirname(fileURLToPath(import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'hub-panel-'))
const token = randomBytes(24).toString('hex')
writeFileSync(join(dir, 'hash'), createHash('sha256').update(token).digest('hex'))
const socketPath = join(dir, 'hub.sock')
const key = randomBytes(32).toString('base64url')
const bridgeKey = randomBytes(32).toString('base64url')
const courierKey = randomBytes(32).toString('base64url')
const panelKey = randomBytes(32).toString('base64url')
const root = process.getuid() === 0
const hash = (value) => ({ sha256: createHash('sha256').update(value).digest('hex'), createdAt: new Date().toISOString() })
const registryPath = join(dir, 'clients.json')
const registryClients = [
  { id: 'ui', kind: 'internal', scopes: ['view', 'jobs:cancel', 'agents:resume'], keys: [hash(key)] },
  { id: 'claude', kind: 'internal', scopes: ['jobs:read', 'jobs:create', 'jobs:code', 'jobs:cancel', 'view'], keys: [] },
  { id: 'bridge', kind: 'internal', scopes: ['view', 'jobs:read', 'jobs:create', 'jobs:code', 'jobs:cancel', 'notices', 'workflows', 'agents:resume'], keys: [hash(bridgeKey)] },
  { id: 'panel', kind: 'internal', scopes: ['panel:read'], keys: [hash(panelKey)] },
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

const panel = { 'x-jarvis-client': 'panel', 'x-jarvis-key': panelKey }

test('the panel key reads helpers, queues and a job, and can do nothing else', async () => {
  const made = await call('POST', '/api/jobs', bridgeHeaders, { agent: 'chatgpt', type: 'text', task: 'Проверка панели: сложить 2 и 3. Ключ sk-abcdefghijklmnop' })
  assert.ok(made.status < 300, JSON.stringify(made.body))
  const seen = await call('GET', '/api/panel', panel)
  assert.equal(seen.status, 200)
  assert.ok(seen.body.agents.some((a) => a.id === 'chatgpt' && a.title && Array.isArray(a.capabilities)))
  const job = seen.body.jobs[0]
  assert.equal(job.agent, 'chatgpt')
  assert.equal(seen.body.queues[job.status], 1)
  assert.doesNotMatch(JSON.stringify(seen.body), /sk-abcdef/)
  const one = await call('GET', `/api/panel/jobs/${job.id}`, panel)
  assert.equal(one.status, 200)
  assert.match(one.body.task, /скрыто/)
  assert.equal((await call('GET', '/api/panel/jobs/j-20000101-000000', panel)).status, 404)
})

test('every other address refuses the panel key, and only that key opens the panel addresses', async () => {
  for (const [method, path] of [['GET', '/api/jobs'], ['GET', '/api/agents'], ['GET', '/api/overview'], ['GET', '/api/plans'], ['GET', '/api/graphs'],
    ['GET', '/api/inbox'], ['GET', '/api/deliveries'], ['GET', '/'], ['POST', '/api/jobs'], ['POST', '/api/panel'], ['DELETE', '/api/reference'], ['POST', '/mcp']]) {
    const r = await call(method, path, panel, method === 'GET' ? undefined : { agent: 'chatgpt', task: 'x' })
    assert.equal(r.status, 403, `${method} ${path}`)
  }
  for (const headers of [uiHeaders, bridgeHeaders, {}, { 'x-jarvis-client': 'panel' }, { 'x-jarvis-client': 'panel', 'x-jarvis-key': key }, { 'x-jarvis-client': 'panel', 'x-jarvis-hub-token': token }]) {
    assert.equal((await call('GET', '/api/panel', headers)).status, 403)
  }
})
