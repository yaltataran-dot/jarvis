import assert from 'node:assert/strict'
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

// Use the real support modules in a full checkout. The task copy omits them.
const stubs = {
  'router.mjs': 'export const PROJECTS = ["tech"]',
  'jsonStrict.mjs': 'export const hasDuplicateKeys = () => false',
  'verify.mjs': `
    export const pickVerifier = () => 'dot'
    export const suspectResult = () => false
    export const parseVerdict = () => ({ verdict: 'pass' })
    export const outcomeOfVerdict = () => ({ ok: true })
  `,
  'candidates.mjs': 'export const draftFrom = () => ({}), enqueue = () => ({})',
}
const hook = registerHooks({
  resolve(specifier, context, next) {
    const file = specifier.slice(2)
    if (specifier.startsWith('./') && Object.hasOwn(stubs, file) &&
        !existsSync(new URL(specifier, context.parentURL))) {
      return { url: 'data:text/javascript,' + encodeURIComponent(stubs[file]), shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const { createGraphRunner } = await import('../graphRunner.mjs')
const { createPlanRunner } = await import('../planRunner.mjs')
const { PLAN_LIMITS } = await import('../planCheck.mjs')
hook.deregister()

const owner = 'bridge'
const other = 'claude'
const node = (id, fields = {}) => ({ id, goal: 'Draft a summary', executor: 'gpt', kind: 'text', criteria: 'Provide a summary', ...fields })
const hour = 3_600_000

function fixture({ dotReady = true } = {}) {
  let state = {}, snapshot, graphs, plans
  let seq = 1, elapsed = 0, jobCount = 0, saves = 0
  const jobs = new Map()
  const launched = []
  const now = () => new Date(Date.UTC(2026, 11, 11) + elapsed).toISOString()
  const save = () => { snapshot = JSON.stringify(state); saves++ }
  const link = () => {
    const jobId = String(++jobCount)
    jobs.set(jobId, { final: false })
    return { jobId }
  }
  const canReadProject = () => true
  const jobView = id => jobs.get(id)
  const cancelJob = id => jobs.set(id, { final: true, ok: false, reason: 'cancelled' })
  const executors = Object.fromEntries(['gpt', 'dot'].map(id => [id, { ready: true, canRead: true, remaining: 100 }]))
  executors.dot.ready = dotReady
  function start() {
    graphs = createGraphRunner({ state, save, now, canReadProject, jobView, cancelJob,
      launchText(n) { launched.push(n.id); return link() },
      launchVerify() { launched.push('verify'); return link() },
      verifyNonce: () => 'test-nonce',
    })
    plans = createPlanRunner({ state, save, now, canReadProject, jobView, cancelJob, graphs,
      launchProposal: link, context: project => ({ project, executors, reserve: 8, rules: { seq } }),
    })
    graphs.recoverOnStart()
    plans.recoverOnStart()
  }
  start()
  return {
    get state() { return state }, get plans() { return plans }, get graphs() { return graphs }, get saves() { return saves },
    launched, jobs, now,
    advance(ms) { elapsed += ms },
    changeRules() { seq++ },
    enableDot() { executors.dot.ready = true },
    restart() { state = JSON.parse(snapshot); start() },
    checked(key = 'plan', client = owner, fields = {}) {
      const { plan } = plans.create({ project: 'tech', goal: 'Write a summary', requestKey: key }, client)
      jobs.set(state.plans.find(item => item.id === plan.id).jobId, {
        final: true, ok: true, result: JSON.stringify({ nodes: [node('a', { goal: 'x'.repeat(250), ...fields })] }),
      })
      plans.tick()
      assert.equal(plans.get(plan.id, client).status, 'checked')
      return plan.id
    },
    graph(key = 'graph', nodes = [node('a'), node('b', { deps: ['a'] })], client = owner) {
      const created = graphs.create({ project: 'tech', nodes, requestKey: key }, client)
      assert.equal(created.code, 201)
      return created.graph.id
    },
    finish(id, nodeId, result = 'summary') {
      const current = state.graphs.find(g => g.id === id).nodes.find(n => n.id === nodeId)
      jobs.set(current.jobId, { final: true, ok: true, result, executor: 'gpt' })
      graphs.tick()
    },
  }
}

function decide(f, offer, decision = 'approve', client = owner) {
  return f.plans.voiceDecision({ id: offer.id, token: offer.token, decision }, client)
}

test('voice offer selection, bounded summary, rotation, and client isolation', () => {
  const f = fixture()
  assert.deepEqual(f.plans.voiceOffer({}, owner), { reason: 'missing' })
  const id = f.checked()
  f.checked('other', other)
  const offer = f.plans.voiceOffer({}, owner)
  assert.deepEqual(offer.nodes, [{ goal: 'x'.repeat(200) }])
  assert.equal(offer.count, 1)
  assert.deepEqual(offer.unverifiable, { count: 0, ids: [] })
  assert.equal(offer.id, id)
  assert.equal(Date.parse(offer.expiresAt) - Date.parse(f.now()), 600_000)
  assert.ok(!JSON.stringify(f.state).includes(offer.token))
  assert.ok(!JSON.stringify(f.plans.list(owner)).includes(f.state.plans[0].voiceOffer.hash))
  assert.deepEqual(decide(f, offer, 'approve', other), { code: 409, reason: 'invalid' })
  assert.deepEqual(f.plans.voiceOffer({ id }, other), { reason: 'missing' })
  f.checked('second')
  assert.deepEqual(f.plans.voiceOffer({}, owner), { reason: 'ambiguous' })
  const fresh = f.plans.voiceOffer({ id }, owner)
  assert.deepEqual(decide(f, offer), { code: 409, reason: 'invalid' })
  assert.equal(decide(f, fresh, 'reject').plan.status, 'cancelled')
  assert.deepEqual(decide(f, fresh), { code: 409, reason: 'used' })
})

test('voice approval and replay survive restart and produce one graph', () => {
  const f = fixture()
  f.checked()
  const offer = f.plans.voiceOffer({}, owner)
  f.restart()
  const approved = decide(f, offer)
  assert.equal(approved.code, 201)
  f.restart()
  const replay = decide(f, offer)
  assert.equal(replay.code, 200)
  assert.equal(replay.replay, true)
  assert.equal(replay.graph.id, approved.graph.id)
  assert.equal(f.state.graphs.length, 1)
  assert.deepEqual(decide(f, offer, 'reject'), { code: 409, reason: 'used' })
})

test('voice tokens expire at both deadlines and are bound to rules and fingerprint', () => {
  const f = fixture()
  function refused(offer, reason) {
    const state = JSON.stringify(f.state)
    const saves = f.saves
    const jobs = [...f.jobs]
    assert.deepEqual(decide(f, offer), { code: 409, reason })
    assert.equal(JSON.stringify(f.state), state)
    assert.equal(f.saves, saves)
    assert.deepEqual([...f.jobs], jobs)
    assert.deepEqual(f.launched, [])
  }
  f.checked()
  const offer = f.plans.voiceOffer({}, owner)
  f.advance(600_000)
  refused(offer, 'expired')
  const changedRules = f.plans.voiceOffer({}, owner)
  f.changeRules()
  refused(changedRules, 'invalid')
  const changedPlan = f.plans.voiceOffer({}, owner)
  const plan = f.state.plans[0]
  const fingerprint = plan.fingerprint
  plan.fingerprint = 'changed'
  refused(changedPlan, 'invalid')
  plan.fingerprint = fingerprint
  f.advance(PLAN_LIMITS.ttlMs - 600_000 - 1000)
  const nearExpiry = f.plans.voiceOffer({}, owner)
  assert.equal(Date.parse(nearExpiry.expiresAt) - Date.parse(f.now()), 1000)
  f.advance(1000)
  refused(nearExpiry, 'expired')
  assert.deepEqual(f.plans.voiceOffer({}, owner), { reason: 'missing' })
})

test('paused graphs survive restart and settle work before resuming launches', () => {
  const f = fixture()
  const id = f.graph()
  f.graphs.tick()
  assert.equal(f.graphs.pause(id, other), null)
  assert.equal(f.graphs.pause(id, owner).status, 'paused')
  f.restart()
  assert.equal(f.graphs.get(id, owner).status, 'paused')
  f.finish(id, 'a')
  assert.deepEqual(f.launched, ['a'])
  assert.deepEqual(f.graphs.get(id, owner).nodes.map(n => n.state), ['done', 'pending'])
  assert.equal(f.graphs.resume(id, owner).status, 'running')
  f.graphs.tick()
  assert.deepEqual(f.launched, ['a', 'b'])
})

test('a pause holds the verifier of an already finished node; it starts after resume', () => {
  const f = fixture()
  const id = f.graph('verify', [node('a', { verify: true }), node('b', { deps: ['a'] })])
  f.graphs.tick()
  f.graphs.pause(id, owner)
  f.finish(id, 'a')
  f.graphs.tick()
  assert.deepEqual(f.launched, ['a'], 'no billable verifier while paused')
  assert.equal(f.state.graphs[0].nodes[0].phase, undefined)
  assert.equal(f.graphs.resume(id, owner).status, 'running')
  f.graphs.tick()
  assert.deepEqual(f.launched, ['a', 'verify'])
  assert.equal(f.state.graphs[0].nodes[0].phase, 'verifying')
})

test('paused graphs can be cancelled and expire after 24 hours', () => {
  const f = fixture()
  const id = f.graph()
  f.graphs.tick()
  f.graphs.pause(id, owner)
  assert.equal(f.graphs.cancel(id).status, 'cancelled')
  const expired = f.graph('expired')
  f.graphs.pause(expired, owner)
  f.advance(24 * hour)
  f.graphs.tick()
  assert.equal(f.graphs.get(expired, owner).status, 'paused')
  f.advance(1)
  f.restart()
  const graph = f.graphs.get(expired, owner)
  assert.equal(graph.status, 'cancelled')
  assert.deepEqual(graph.nodes.map(n => n.reason), ['pause-expired', 'pause-expired'])
})

test('urgent is owner-only, idempotent and only changes unstarted nodes', () => {
  const f = fixture()
  const id = f.graph('urgent', [node('a', { priority: 1 }), node('b', { deps: ['a'], priority: 0 })])
  f.graphs.tick()
  assert.equal(f.graphs.urgent(id, other), null)
  assert.deepEqual(f.graphs.urgent(id, owner).nodes.map(n => n.priority), [1, 2])
  const saves = f.saves
  f.graphs.urgent(id, owner)
  assert.equal(f.saves, saves)
  assert.equal(f.state.graphs[0].nodes[1].urgent, true)
})

test('announcements are final, owner-only, capped, newest first and persistent', () => {
  const f = fixture()
  const ids = []
  for (let i = 0; i < 21; i++) {
    f.advance(1)
    ids.push(f.graph(String(i)))
    f.graphs.cancel(ids.at(-1))
  }
  const active = f.graph('active')
  const id = ids.at(-1)
  assert.deepEqual(f.graphs.pendingAnnouncements(owner).map(g => g.id), ids.slice(1).reverse())
  assert.deepEqual(f.graphs.pendingAnnouncements(other), [])
  assert.equal(f.graphs.announced(active, owner), false)
  assert.equal(f.graphs.announced(id, other), null)
  const announced = f.graphs.announced(id, owner).announcedAt
  f.advance(1)
  f.restart()
  assert.equal(f.graphs.announced(id, owner).announcedAt, announced)
  assert.ok(!f.graphs.pendingAnnouncements(owner).some(graph => graph.id === id))
})

test('result byte and character bounds, truncation, and owner isolation', () => {
  const f = fixture()
  const nodes = Array.from({ length: 12 }, (_, i) => node('a' + i, { goal: '⭐'.repeat(200) }))
  const id = f.graph('result', nodes)
  f.graphs.tick()
  for (const n of nodes) f.finish(id, n.id, '\u0001🙂'.repeat(3000))
  const report = f.graphs.result(id, owner)
  assert.equal(report.nodes.length, 12)
  assert.ok(report.nodes.every(n => n.state === 'done'))
  assert.ok(report.nodes.every(n => n.result.length <= 6000))
  assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 30_000)
  assert.equal(report.truncated, true)
  assert.equal(f.graphs.result(id, other), null)
})

// Exercise the server's actual route handlers with simulated request, response and authentication.
const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
test('urgent admission preserves the reserve at the routing and code dispatch boundaries', () => {
  const agent = { id: 'codex' }
  let remaining = 8
  const { codeRouting, codeTakeReason, graphTextRouting } = runInNewContext(
    source.slice(source.indexOf('function codeRouting'), source.indexOf('const codeCanTake')) +
    source.slice(source.indexOf('function graphTextRouting'), source.indexOf('function launchGraphText')) +
    ';({ codeRouting, codeTakeReason, graphTextRouting })',
    {
      AGENTS: [agent], routingView: a => ({ descriptor: a, limits: {} }),
      CODE_RESERVE: 8, DAILY_CODE: { codex: 40 }, codeToday: () => 40 - remaining,
      holdOf: () => null, SKIP: { reserve: 'reserve' }, skipReason: () => null,
      rules: { canReadProject: () => true }, byId: () => agent, verifierRemaining: () => remaining,
    },
  )
  const urgent = { priority: 2, preserveReserve: true }
  assert.equal(codeRouting('docs', ['codex'], urgent.priority, [], urgent).priority, 0)
  assert.equal(codeTakeReason(agent, urgent), 'reserve')
  assert.equal(graphTextRouting('docs', ['codex'], 2, urgent).views[0].limits.limitedCategories[0], 'docs')
  assert.equal(codeTakeReason(agent, { priority: 2 }), null)
  remaining++
  assert.equal(codeTakeReason(agent, urgent), null)
  assert.equal(graphTextRouting('docs', ['codex'], 2, urgent).views[0].limits.limitedCategories, undefined)
})

function handlers(f) {
  return runInNewContext(
    source.slice(source.indexOf('async function handleGraphRequest'), source.indexOf('async function handleCandidateRequest')) +
    '\n;({ handleGraphRequest, handlePlanRequest })',
    { graphs: f.graphs, plans: f.plans, Buffer, hasRuleFields: () => false, hasGraphFields: () => false,
      send: (_res, code, body) => ({ code, body }) },
  )
}

test('[SIMULATED HTTP] voice offer reports unavailable verification by node ID and keeps explicit approval', async () => {
  const f = fixture({ dotReady: false })
  const id = f.checked('plan', owner, { verify: true })
  const { handlePlanRequest } = handlers(f)
  const post = (path, body) => handlePlanRequest(
    Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST' }),
    null, path, owner, () => true, () => true, () => ({ code: 403 }),
  )
  const offer = await post('/api/plans/voice-offer', { id })
  assert.equal(offer.code, 200)
  assert.deepEqual(offer.body.unverifiable, { count: 1, ids: ['a'] })
  assert.equal(f.state.graphs.length, 0)
  const approved = await post('/api/plans/voice-decision', { id, token: offer.body.token, decision: 'approve' })
  assert.equal(approved.code, 201)
  assert.equal(f.state.graphs[0].nodes[0].verify, true)
  assert.equal(f.state.graphs[0].nodes[0].verifyWaived, true)
  f.enableDot()
  f.graphs.tick()
  f.restart()
  f.finish(approved.body.graph.id, 'a')
  assert.deepEqual(f.launched, ['a'])
  assert.equal(f.state.graphs[0].nodes[0].verifyWaived, true)
  assert.equal(f.graphs.get(approved.body.graph.id, owner).status, 'done')
})

test('[SIMULATED] a changed waiver list invalidates an outstanding voice token', () => {
  const f = fixture({ dotReady: false })
  const id = f.checked('plan', owner, { verify: true })
  const offer = f.plans.voiceOffer({ id }, owner)
  f.state.plans[0].unverifiable = []
  assert.deepEqual(decide(f, offer), { code: 409, reason: 'invalid' })
  assert.equal(f.state.graphs.length, 0)
})

test('HTTP handlers enforce scope and return 404 for foreign graphs', async () => {
  const f = fixture()
  const id = f.graph()
  const plan = f.checked()
  const { handleGraphRequest, handlePlanRequest } = handlers(f)
  const deny = () => ({ code: 403 })
  const allowed = () => true
  const denied = () => false
  const req = (method, body = {}) => Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method })

  const noNotices = scope => scope !== 'notices' // a caller with graphs:create but without the notices scope cannot read or set told-state
  assert.equal((await handleGraphRequest(req('POST'), null, '/api/graphs/' + id + '/announced', owner, noNotices, allowed, allowed, deny)).code, 403)
  assert.equal((await handleGraphRequest({ ...req('GET'), method: 'GET', url: '/api/graphs?pending=announce' }, null, '/api/graphs', owner, noNotices, allowed, allowed, deny)).code, 403)
  for (const action of ['pause', 'resume', 'urgent', 'announced', 'result']) {
    const url = '/api/graphs/' + id + '/' + action // production passes the pathname
    const method = action === 'result' ? 'GET' : 'POST'
    assert.equal((await handleGraphRequest(req(method), null, url, other, denied, denied, allowed, deny)).code, 403)
    assert.equal((await handleGraphRequest(req(method), null, url, other, allowed, allowed, allowed, deny)).code, 404)
  }
  assert.equal((await handlePlanRequest(req('POST'), null, '/api/plans/voice-offer', other, denied, denied, deny)).code, 403)
  const offer = await handlePlanRequest(req('POST', { id: plan }), null, '/api/plans/voice-offer', owner, allowed, allowed, deny)
  assert.equal(offer.code, 200)
  const body = { id: plan, token: offer.body.token, decision: 'approve' }
  const foreign = await handlePlanRequest(req('POST', body), null, '/api/plans/voice-decision', other, allowed, allowed, deny)
  assert.equal(foreign.code, 409)
  assert.equal(foreign.body.reason, 'invalid')
  const answer = await handlePlanRequest(req('POST', body), null, '/api/plans/voice-decision', owner, allowed, allowed, deny)
  assert.equal(answer.code, 201)
})

test('[SIMULATED HTTP] keyed graph, plan and candidate rights matrix', async () => {
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end))
  const create = 'graphs:create'
  const control = 'graphs:control'
  const notices = 'notices'
  const plans = 'plans:create'
  const propose = 'memory:propose'
  const all = [create, control, notices, plans, propose]
  const cases = [
    { id: 'claude', scopes: [create, control, plans, propose], expected: [create, control, plans, propose] },
    { id: 'bridge', scopes: [create, control, notices, plans], expected: [create, control, notices, plans] },
    { id: 'claude', scopes: [control], expected: [control] },
    { id: 'bridge', scopes: [create, plans], expected: [create, plans] },
    { id: 'bridge', scopes: [notices], expected: [] },
    { id: 'bridge', scopes: [plans], expected: [plans] },
    ...['ui', 'dot-gateway', 'courier'].map(id => ({ id, scopes: all, expected: [] })),
    { id: 'claude', job: {}, scopes: [control], expected: [] },
    { id: 'bridge', job: { graph: 'g-001' }, scopes: all, expected: [] },
    ...['claude', 'bridge', 'courier'].map(id => ({ id, legacy: true, expected: [] })),
    { id: 'bridge', legacy: true, wrongKey: true, expected: [] },
  ]

  for (const { id, scopes, expected, job, legacy, wrongKey } of cases) {
    const f = fixture()
    const active = f.graph('active', undefined, id)
    const final = f.graph('final', undefined, id)
    f.graphs.cancel(final)
    const plan = f.checked('plan', id)
    const voice = f.checked('voice', id)
    const offer = f.plans.voiceOffer({ id: voice }, id)
    const candidate = 'c-000000000001'
    f.state.jobs = []
    f.state.candidates = [{ id: candidate, project: 'tech', status: 'new' }]
    const key = 'simulated-key'
    const shared = 'sim-legacy'
    const dispatch = runInNewContext(
      section('function hasGraphFields', 'function claimedInbox') +
      section('const server = createServer', 'rmSync(SOCKET, { force: true })') + '\n;server',
      {
        URL, Buffer, createHash, timingSafeEqual, process: { env: {} }, HERE: '.',
        join: (...parts) => parts.join('/'), readFileSync: () => createHash('sha256').update(shared).digest('hex'),
        console: { warn() {}, error: console.error }, createServer: handler => handler,
        loadClients: () => ({
          legacyClient: () => ({ kind: 'internal', scopes: scopes ?? ['jobs:read'] }),
          authenticate: request => ({
            ok: request.id === id && request.key === key && !!scopes,
            client: { id, scopes, job },
          }),
        }),
        hasScope: (caller, scope) => caller?.scopes.includes(scope),
        dot: null, shuttingDown: false, state: f.state, graphs: f.graphs, plans: f.plans,
        hasRuleFields: () => false, rules: { canReadProject: () => true },
        save: () => {}, send: (_res, code, body) => ({ code, body }),
      },
    )
    const headers = { 'x-jarvis-client': id }
    if (legacy) headers['x-jarvis-hub-token'] = shared
    if (!legacy || wrongKey) headers['x-jarvis-key'] = wrongKey ? 'wrong-key' : key
    async function call(scope, status, method, url, body = {}, extraScope) {
      const before = JSON.stringify(f.state)
      const saves = f.saves
      const jobs = [...f.jobs]
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method, url, headers })
      const allowed = expected.includes(scope) && (!extraScope || expected.includes(extraScope))
      const response = await dispatch(req, null)
      assert.equal(response.code, allowed ? status : 403, `${id} ${scopes ?? 'legacy'} ${method} ${url}`)
      if (!allowed) {
        assert.equal(JSON.stringify(f.state), before)
        assert.equal(f.saves, saves)
        assert.deepEqual([...f.jobs], jobs)
        assert.deepEqual(f.launched, [])
      }
      return response.body
    }

    await call(create, 201, 'POST', '/api/graphs', { project: 'tech', nodes: [node('a')], requestKey: 'http-graph' })
    for (const suffix of ['', '/' + active, '/' + final + '/result'])
      await call(create, 200, 'GET', '/api/graphs' + suffix)
    for (const action of ['pause', 'resume', 'urgent', 'cancel'])
      await call(control, 200, 'POST', '/api/graphs/' + active + '/' + action)
    await call(notices, 200, 'GET', '/api/graphs?pending=announce', {}, create)
    await call(notices, 200, 'POST', '/api/graphs/' + final + '/announced', {}, create)
    await call(plans, 201, 'POST', '/api/plans', { project: 'tech', goal: 'Draft a summary', requestKey: 'http-plan' })
    for (const suffix of ['', '/' + plan])
      await call(plans, 200, 'GET', '/api/plans' + suffix)
    await call(plans, 201, 'POST', '/api/plans/' + plan + '/approve', {}, create)
    const renewed = await call(plans, 200, 'POST', '/api/plans/voice-offer', { id: voice })
    const body = { id: voice, token: renewed?.token ?? offer.token }
    await call(plans, 201, 'POST', '/api/plans/voice-decision', { ...body, decision: 'approve' }, create)
    if (!expected.includes(create))
      await call(plans, 200, 'POST', '/api/plans/voice-decision', { ...body, decision: 'reject' })
    await call(plans, expected.includes(create) ? 409 : 200, 'POST', '/api/plans/' + plan + '/cancel')
    await call(propose, 200, 'GET', '/api/candidates')
    await call(propose, 200, 'POST', '/api/candidates/' + candidate + '/handled', { status: 'rejected' })
    if (legacy && !wrongKey && ['claude', 'bridge'].includes(id))
      assert.equal((await dispatch({ headers, method: 'GET', url: '/api/jobs' }, null)).code, 200)
  }
})

test('[SIMULATED] the bridge owns plans as the owner\'s voice channel; no other client gains project rights', async () => {
  const { RULE_READ_PROJECTS } = await import('../ruleManifest.mjs')
  assert.deepEqual([...RULE_READ_PROJECTS.bridge], ['jarvis', 'tech', 'helpers', 'yug-transfer'])
  for (const id of ['ui', 'courier', 'dot-gateway', 'chatgpt-gateway']) assert.equal(Object.hasOwn(RULE_READ_PROJECTS, id), false, id)
  assert.deepEqual([...RULE_READ_PROJECTS.dot], ['tech', 'helpers', 'yug-transfer'])
})

test('[SIMULATED] plan/graph/verifier jobs are invisible without an individual key and cannot be cancelled without graphs:control', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
  const fn = src.slice(src.indexOf('function canReadJobProject'), src.indexOf('const registry = loadClients'))
  const { runInNewContext } = await import('node:vm')
  const canRead = runInNewContext(fn + ';canReadJobProject', { rules: { canReadProject: () => true } })
  const job = { by: 'bridge', graph: { id: 'g-1' }, project: 'tech' }
  assert.equal(canRead(job, 'bridge', true), true)
  assert.equal(canRead(job, 'bridge', false), false) // the legacy shared token
  assert.equal(canRead({ ...job, graph: undefined, graphVerify: {} }, 'bridge', false), false)
  assert.equal(canRead({ by: 'bridge', project: 'tech' }, 'bridge', false), true) // ordinary jobs unchanged
  assert.match(src, /\(j\.graph && !can\('graphs:control'\)\)/)
})
