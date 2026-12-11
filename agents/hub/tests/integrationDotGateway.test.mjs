import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const server = new URL('../server.mjs', import.meta.url)
const task = 'Compare public research methods'
const gateway = 'chatgpt-gateway'
const dot = 'dot-gateway'
const foreignJob = 'j-20261211-000001'
const graph = 'g-00000000-0000-4000-8000-000000000001'
const plan = 'p-00000000-0000-4000-8000-000000000001'

async function eventually(check) {
  const end = Date.now() + 10_000
  do {
    const value = await check()
    if (value) return value
    await delay(75)
  } while (Date.now() < end)
  assert.fail('Timed out waiting for hub protocol state')
}

async function fixture(t, { leaseMs, dispatchTimeout = 30_000 } = {}) {
  const tmp = process.cwd()
  const data = mkdtempSync(join(tmp, 'jarvis-dot-'))
  let hub, exited
  t.after(async () => {
    try { await stop() } finally { rmSync(data, { recursive: true, force: true }) }
  })
  const socketPath = join(data, 'hub.sock')
  const registry = join(data, 'clients.json')
  const bearer = randomBytes(32).toString('hex')
  const clients = [
    [dot, ['mcp:dot'], ['dot']],
    [gateway, ['inbox', 'jobs:research', 'jobs:read']],
    ['claude', ['jobs:create', 'jobs:read', 'graphs:create', 'plans:create']],
  ]
  const keys = Object.fromEntries(clients.map(([id]) => [id, randomBytes(32).toString('base64url')]))
  const headers = id => ({ 'x-jarvis-client': id, 'x-jarvis-key': keys[id] })
  function writeRegistry(revoked) {
    writeFileSync(registry + '.tmp', JSON.stringify({ clients: clients.map(([id, scopes, actFor]) => ({
      id, kind: id === 'claude' ? 'internal' : 'external', scopes, actFor,
      keys: [{ sha256: createHash('sha256').update(keys[id]).digest('hex'),
        createdAt: new Date().toISOString(), ...(id === revoked ? { notAfter: '2000-01-01T00:00:00Z' } : {}) }],
    })) }), { mode: 0o600 })
    renameSync(registry + '.tmp', registry)
  }
  writeRegistry()
  const stateFile = join(data, 'state.json')
  const createdAt = new Date().toISOString()
  writeFileSync(stateFile, JSON.stringify({
    jobs: [{ id: foreignJob, by: 'claude', agent: 'chatgpt', type: 'text', status: 'done',
      createdAt, finishedAt: createdAt, items: [{ n: 1, status: 'done', text: 'Owner report' }] }],
    graphs: [{ id: graph, owner: 'claude', project: 'tech', status: 'done', key: 'foreign-graph',
      createdAt, finishedAt: createdAt, nodes: [] }],
    plans: [{ id: plan, owner: 'claude', project: 'tech', status: 'cancelled', goal: task, createdAt, nodes: [] }],
  }))

  // Adapt only the child-process configuration. Keep the hub router, Dot handler,
  // client authentication, queue, journal and persistence on their real code paths.
  const overrides = {
    './agents/index.mjs': `
      export const LOCAL_MODELS = []
      export const AGENTS = [{ id: 'chatgpt', title: 'ChatGPT', role: 'executor',
        capabilities: ['text'], status: async () => ({ state: 'registered' }) }]
      export const byId = id => AGENTS.find(agent => agent.id === id)
      export const descriptorOf = agent => agent.registryMetadata ?? {}
      export const registerAgent = agent => AGENTS.push(agent)
    `,
    './agents/dot.mjs': `
      export * from ${JSON.stringify(new URL('./agents/dot.mjs', server).href)}
      import { createDot as original } from ${JSON.stringify(new URL('./agents/dot.mjs', server).href)}
      export const createDot = options => original({ ...options, production: false, probe: true,
        timeout: ${dispatchTimeout}, claimTimeout: 10_000 })
    `,
    './clients.mjs': `
      export * from ${JSON.stringify(new URL('./clients.mjs', server).href)}
      import { loadClients as original } from ${JSON.stringify(new URL('./clients.mjs', server).href)}
      export const loadClients = file => original(file, { ownerUid: process.getuid() })
    `,
  }
  if (leaseMs !== undefined) overrides['./jobLifecycle.mjs'] = `
    export * from ${JSON.stringify(new URL('./jobLifecycle.mjs', server).href)}
    import { createLifecycle as original } from ${JSON.stringify(new URL('./jobLifecycle.mjs', server).href)}
    export function createLifecycle(...args) {
      const lifecycle = original(...args)
      const claim = lifecycle.claim
      lifecycle.claim = (job, holder, options) => claim(job, holder, { ...options, leaseMs: ${leaseMs} })
      return lifecycle
    }
  `
  const preload = join(data, 'preload.mjs')
  writeFileSync(preload, `
    import { registerHooks } from 'node:module'
    const overrides = ${JSON.stringify(overrides)}
    registerHooks({ resolve(specifier, context, next) {
      if (context.parentURL === ${JSON.stringify(server.href)} && Object.hasOwn(overrides, specifier))
        return { url: 'data:text/javascript,' + encodeURIComponent(overrides[specifier]), shortCircuit: true }
      return next(specifier, context)
    } })
  `)

  const call = (method, path, auth = headers(gateway), body) => new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = request({ socketPath, method, path, agent: false, headers: {
      ...auth, ...(raw ? { 'content-type': 'application/json', 'content-length': raw.length } : {}),
    } }, res => {
      res.setEncoding('utf8')
      let output = ''
      res.on('data', chunk => { output += chunk })
      res.on('error', reject)
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: output ? JSON.parse(output) : null }) }
        catch (error) { reject(error) }
      })
    })
    req.setTimeout(3000, () => req.destroy(new Error('Hub request timed out')))
    req.on('error', reject)
    req.end(raw)
  })
  async function stop() {
    if (!hub) return
    hub.kill('SIGKILL')
    await exited
    rmSync(socketPath, { force: true })
  }
  async function start(legacy = '1') {
    // Pass only fixture settings so host credentials and live endpoints stay out of the child.
    hub = spawn(process.execPath, ['--import', preload, fileURLToPath(server)], {
      cwd: data,
      env: { PATH: process.env.PATH, HOME: data, TMPDIR: tmp, HUB_DATA: data,
        HUB_SOCKET: socketPath, HUB_CLIENTS: registry, HUB_LEGACY_TOKEN: legacy, HUB_RULES_MODE: 'off',
        HUB_CALLER_HASH: join(data, 'unused-hash'), JARVIS_DOT_TOKEN: bearer },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    exited = once(hub, 'exit')
    let errors = ''
    hub.stderr.on('data', chunk => { errors += chunk })
    await eventually(async () => {
      if (hub.exitCode !== null || hub.signalCode !== null) throw new Error('Hub exited during startup: ' + errors)
      if (!existsSync(socketPath)) return false
      try { return (await call('GET', '/health', {})).status === 200 }
      catch (error) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error
      }
    })
  }
  await start()
  const legacy = { authorization: 'Bearer ' + bearer, 'x-jarvis-client': 'dot' }
  const mcp = (method, params, auth = headers(dot)) =>
    call('POST', '/mcp', auth, { jsonrpc: '2.0', id: 1, method, params })
  const tool = async (name, args, auth) => {
    const { status, body } = await mcp('tools/call', { name, arguments: args }, auth)
    if (status !== 200 || body.error) return { status, error: body.error?.code }
    return { status, isError: body.result.isError, ...JSON.parse(body.result.content[0].text) }
  }
  const claimDot = (id, auth) => tool('get_job', { job_id: id }, auth)
  const waitForDot = (id, auth) => eventually(async () => {
    const reply = await claimDot(id, auth)
    assert.equal(reply.status, 200)
    assert.equal(reply.isError, false)
    return reply.claimed && reply
  })
  const resultDot = (id, claim, fields) =>
    tool('submit_result', { job_id: id, claim, outcome: 'done', report: 'Public report', ...fields })
  const research = requestKey => call('POST', '/api/jobs', headers(gateway),
    { type: 'text', research: 'deep', task, requestKey })
  const saved = id => JSON.parse(readFileSync(stateFile)).jobs.find(job => job.id === id)
  const history = id => readFileSync(join(data, 'job-transitions.jsonl'), 'utf8').trim().split('\n')
    .map(JSON.parse).filter(entry => entry.job === id)
  const answer = id => readFileSync(join(data, 'jobs', id, 'answer.md'), 'utf8')
  return { call, headers, legacy, mcp, claimDot, waitForDot, resultDot, research, saved, history, answer,
    revoke: writeRegistry, restart: async legacyMode => { await stop(); await start(legacyMode) } }
}

test('Dot MCP separates legacy bearer, delegated key and wrong or revoked credentials', async t => {
  const h = await fixture(t)
  assert.equal((await h.mcp('ping', {}, h.legacy)).status, 200)
  assert.equal((await h.mcp('ping', {}, { authorization: h.legacy.authorization })).status, 200)
  assert.equal((await h.mcp('ping', {}, {})).status, 401)
  assert.equal((await h.mcp('ping')).status, 200)
  assert.equal((await h.mcp('ping', {}, h.headers(gateway))).status, 403)
  assert.equal((await h.mcp('ping', {}, { ...h.headers(dot), 'x-jarvis-client': gateway })).status, 403)
  assert.equal((await h.call('GET', '/api/inbox', h.legacy)).status, 403)
  assert.equal((await h.call('GET', '/api/inbox')).status, 200)
  h.revoke(gateway)
  assert.equal((await h.call('GET', '/api/inbox')).status, 403)
  h.revoke(dot)
  assert.equal((await h.mcp('ping', {}, { ...h.headers(dot), authorization: h.legacy.authorization })).status, 403)
  await h.restart('0')
  assert.equal((await h.mcp('ping', {}, h.legacy)).status, 403)
  h.revoke()
  assert.equal((await h.mcp('ping')).status, 200)
})

test('gateway research requestKey creates one Dot job and concurrent claims have one winner', async t => {
  const h = await fixture(t)
  const requests = await Promise.all([h.research('same'), h.research('same')])
  assert.deepEqual(requests.map(r => r.status).sort(), [200, 201])
  const id = requests[0].body.id
  assert.ok(requests.every(r => r.body.id === id && r.body.agent === 'dot'))
  const jobs = await h.call('GET', '/api/jobs')
  assert.equal(jobs.status, 200)
  assert.deepEqual(jobs.body.jobs.map(job => job.id), [id])
  const winner = await eventually(async () => {
    const claims = await Promise.all([h.claimDot(id), h.claimDot(id, h.legacy)])
    assert.ok(claims.every(r => r.status === 200 && r.isError === false))
    const winners = claims.filter(r => r.claimed)
    assert.ok(winners.length <= 1)
    return winners[0]
  })
  assert.equal(winner.task, task)
  const claimed = h.saved(id)
  assert.equal(claimed.lifecycle.state, 'CLAIMED')
  assert.equal(claimed.lifecycle.attempt, 1)
  assert.equal(claimed.lease.holder, 'dot')
  assert.ok(Date.parse(claimed.lease.expiresAt) > Date.now())

  for (const fields of [{ outcome: 'running' }, { report: 12 }, { report: ' ' }, { report: 'x'.repeat(40_001) }]) {
    assert.equal((await h.resultDot(id, winner.claim, fields)).error, -32602)
  }
  assert.equal((await h.resultDot(id, winner.claim, { report: 'x'.repeat(270_000) })).status, 413)
  assert.deepEqual(h.saved(id), claimed)

  assert.equal((await h.resultDot(id, winner.claim)).accepted, true)
  const completed = h.saved(id)
  const history = h.history(id)
  assert.equal(completed.lifecycle.state, 'COMPLETED')
  assert.equal(history.filter(entry => entry.to === 'COMPLETED').length, 1)
  assert.equal((await h.resultDot(id, winner.claim)).duplicate, true)
  assert.equal((await h.resultDot(id, winner.claim, { report: 'Different report' })).isError, true)
  assert.deepEqual(h.saved(id), completed)
  assert.deepEqual(h.history(id), history)
  assert.equal(h.answer(id), 'Public report')
  await h.restart()
  const replay = await h.research('same')
  assert.equal(replay.status, 200)
  assert.equal(replay.body.id, id)
  assert.equal((await h.resultDot(id, winner.claim)).duplicate, true)
  assert.equal(h.history(id).filter(entry => entry.to === 'COMPLETED').length, 1)
})

test('expired Dot lease allows a second claim and refuses the first claimant’s late result', async t => {
  const h = await fixture(t, { leaseMs: 2000, dispatchTimeout: 750 })
  const { status, body: { id } } = await h.research('lease')
  assert.equal(status, 201)
  const first = await h.waitForDot(id, h.legacy)
  const second = await h.waitForDot(id)
  assert.notEqual(second.claim, first.claim)
  assert.equal(h.saved(id).lifecycle.attempt, 2)
  assert.equal((await h.resultDot(id, first.claim)).isError, true)
  assert.equal((await h.resultDot(id, second.claim)).accepted, true)
  assert.equal(h.history(id).filter(entry => entry.reason === 'lease-expired' && entry.to === 'RETRY').length, 1)
  assert.equal(h.history(id).filter(entry => entry.to === 'COMPLETED').length, 1)
})

test('Dot retries timed-out attempts up to its limit and treats an explicit failure as terminal', async t => {
  const h = await fixture(t, { leaseMs: 1200 })
  const { body: { id } } = await h.research('retry-limit')
  const claims = new Set()
  for (let attempt = 1; attempt <= 3; attempt++) {
    claims.add((await h.waitForDot(id)).claim)
    assert.equal(h.saved(id).lifecycle.attempt, attempt)
  }
  assert.equal(claims.size, 3)
  await eventually(() => h.saved(id).lifecycle.state === 'TIMEOUT')
  assert.equal((await h.claimDot(id)).claimed, false)
  assert.equal(h.history(id).filter(entry => entry.to === 'CLAIMED').length, 3)

  const failed = await h.research('explicit-failure')
  assert.equal(failed.status, 201)
  const claim = await h.waitForDot(failed.body.id)
  assert.equal((await h.resultDot(failed.body.id, claim.claim, { outcome: 'failed' })).accepted, true)
  assert.equal(h.saved(failed.body.id).lifecycle.state, 'FAILED')
  assert.equal((await h.claimDot(failed.body.id)).claimed, false)
})

test('gateway cannot read owner jobs, graphs or plans', async t => {
  const h = await fixture(t)
  for (const [path, status] of [
    ['/api/jobs/' + foreignJob, 404], ['/api/jobs/' + foreignJob + '/wait', 404],
    ['/api/graphs', 403], ['/api/graphs/' + graph, 403], ['/api/graphs/' + graph + '/result', 403],
    ['/api/plans', 403], ['/api/plans/' + plan, 403],
  ]) assert.equal((await h.call('GET', path)).status, status, path)
  for (const path of ['/api/jobs/' + foreignJob, '/api/graphs/' + graph, '/api/plans/' + plan])
    assert.equal((await h.call('GET', path, h.headers('claude'))).status, 200, path)
})

test('Inbox retains its live claim through hub restart and records one result', async t => {
  const h = await fixture(t)
  const created = await h.call('POST', '/api/jobs', h.headers('claude'), { type: 'text', agent: 'chatgpt', task })
  assert.equal(created.status, 201)
  const { id } = created.body
  const path = '/api/inbox/' + id
  const action = (suffix, body) => h.call('POST', path + '/' + suffix, h.headers(gateway), body)
  assert.deepEqual((await h.call('GET', '/api/inbox')).body.jobs.map(job => job.id), [id])
  const first = await action('claim', {})
  assert.equal(first.status, 200)
  assert.equal(first.body.claimed, true)
  assert.equal(first.body.task, task)
  await h.restart()
  assert.deepEqual(await action('claim', {}), { status: 200, body: { claimed: false } })
  assert.deepEqual((await h.call('GET', '/api/inbox')).body.jobs, [])
  const result = { claim: first.body.claim, outcome: 'done', report: 'Public Inbox report' }
  assert.equal((await action('result', { ...result, report: ' \n ' })).status, 400)
  assert.equal((await action('result', { ...result, report: 'x'.repeat(310_000) })).status, 413)
  assert.equal(h.saved(id).lifecycle.state, 'CLAIMED')
  assert.deepEqual(await action('result', result), { status: 200, body: { accepted: true } })
  const history = h.history(id)
  const completed = h.saved(id)
  assert.equal(history.filter(entry => entry.to === 'CLAIMED').length, 1)
  assert.equal(history.filter(entry => entry.to === 'COMPLETED').length, 1)
  assert.equal((await action('result', result)).status, 200)
  assert.equal((await action('result', { ...result, report: 'Changed' })).status, 409)
  assert.deepEqual(h.history(id), history)
  assert.deepEqual(h.saved(id), completed)
  assert.equal(h.answer(id), result.report)
})
