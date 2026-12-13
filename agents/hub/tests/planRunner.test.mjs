import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createGraphRunner } from '../graphRunner.mjs'
import { createPlanRunner } from '../planRunner.mjs'
import { buildProposalTask, checkPlan, PLAN_LIMITS } from '../planCheck.mjs'

const body = (requestKey = 'key', fields = {}) => ({ project: 'tech', goal: 'Подготовь сводку.', requestKey, ...fields })
const proposal = (fields = {}) => JSON.stringify({
  nodes: [{ id: 'a', goal: 'Собери материал.', executor: 'gpt', criteria: 'Есть список источников.', ...fields }],
})

function fixture(state = {}, overrides = {}) {
  const jobs = new Map()
  const launches = []
  const snapshots = []
  const cancelled = []
  const denied = new Set()
  const facts = { ready: true, canRead: true, remaining: 30 }
  const rules = { mode: 'required', seq: 1 }
  let clock = Date.parse('2026-12-10T12:00:00Z')
  let nudges = 0
  let failSave = false
  const now = () => new Date(clock).toISOString()
  const save = () => {
    if (failSave === true) throw new Error('disk')
    snapshots.push(structuredClone(state))
    if (failSave === 'after-publish') throw new Error('disk after publish')
  }
  const canReadProject = (_job, owner) => !denied.has(owner)
  const graphs = createGraphRunner({ state, now, save, canReadProject })
  const runner = createPlanRunner({
    state, now, save, graphs, canReadProject,
    // like the hub's planContext: attempts promised to OTHER checked plans are already subtracted from `remaining`
    context: (project, planId) => ({ project, reserve: 8, rules, executors: { gpt: { ...facts, remaining: facts.remaining === null ? null : facts.remaining - state.plans.filter(p => p.id !== planId && p.status === 'checked').reduce((n, p) => n + (p.cost?.gpt ?? 0), 0) } } }),
    launchProposal(plan, refine) {
      launches.push({ id: plan.id, refine })
      const jobId = `j-${launches.length}`
      jobs.set(jobId, { queued: true })
      return { jobId }
    },
    jobView: id => jobs.get(id),
    cancelJob: id => cancelled.push(id),
    nudge: () => { nudges++ },
    ...overrides,
  })
  const finish = (result = proposal()) => {
    jobs.set(`j-${launches.length}`, { final: true, ok: true, result })
    runner.tick()
  }
  return {
    ...runner, state, jobs, launches, snapshots, graphs, cancelled, denied, facts, rules, finish,
    advance: ms => { clock += ms }, nudges: () => nudges,
    failSave: value => { failSave = value },
  }
}

test('[SIMULATED] plan creation requires a key, valid goal and project rights, deduplicates and caps pending plans', () => {
  const f = fixture()
  assert.equal(f.create(body(null), 'claude').code, 400)
  assert.equal(f.create(body('x', { goal: 'x'.repeat(601) }), 'claude').code, 400)
  assert.equal(f.create(body('x', { project: 'unknown' }), 'claude').code, 400)
  f.denied.add('bridge')
  assert.equal(f.create(body(), 'bridge').code, 403)
  const { code, plan } = f.create(body(), 'claude')
  assert.equal(code, 201)
  assert.equal(plan.status, 'proposing')
  assert.equal(f.create(body(), 'claude').plan.id, plan.id)
  assert.equal(f.create(body('key', { goal: 'Другой план.' }), 'claude').code, 409)
  assert.equal(f.create(body('key', { project: 'helpers' }), 'claude').code, 409)
  for (let i = 1; i < PLAN_LIMITS.maxPending; i++) assert.equal(f.create(body(`k${i}`), 'claude').code, 201)
  assert.equal(f.create(body('extra'), 'claude').code, 429)
  assert.equal(f.launches.length, PLAN_LIMITS.maxPending)
})

test('[SIMULATED] no independent verifier is recorded without dropping verification or charging for it', () => {
  const f = fixture()
  const { plan } = f.create(body(), 'claude')
  f.finish(proposal({ verify: true, candidate: true }))
  const checked = f.get(plan.id, 'claude')
  assert.equal(checked.status, 'checked')
  assert.deepEqual(checked.unverifiable, ['a'])
  assert.deepEqual(checked.cost, { gpt: 2 })
  assert.equal(checked.nodes[0].verify, true)
  assert.equal(checked.nodes[0].candidate, true)
  assert.equal(f.approve(plan.id, 'claude').code, 201)
  assert.equal(f.state.graphs[0].nodes[0].verify, true)
  assert.equal(f.state.graphs[0].nodes[0].verifyWaived, true)
})

test('[SIMULATED] a change in unverifiable nodes changes the approval fingerprint', () => {
  const plan = JSON.parse(proposal({ verify: true }))
  const ready = { ready: true, canRead: true, remaining: 30 }
  const executors = { gpt: ready, dot: ready }
  const withVerifier = checkPlan(plan, { project: 'tech', executors })
  const withoutVerifier = checkPlan(plan, { project: 'tech', executors, verifiers: {} })
  assert.deepEqual(withVerifier.unverifiable, [])
  assert.deepEqual(withoutVerifier.unverifiable, ['a'])
  assert.notEqual(withVerifier.fingerprint, withoutVerifier.fingerprint)
})

test('[SIMULATED] a checked proposal requires approval and the graph and approval survive one snapshot', () => {
  const f = fixture()
  const { plan } = f.create(body(), 'claude')
  assert.equal(f.approve(plan.id, 'claude').code, 409)
  f.finish()
  const checked = f.get(plan.id, 'claude')
  assert.equal(checked.status, 'checked')
  assert.deepEqual(checked.rules, { mode: 'required', seq: 1 })
  assert.equal(checked.nodes[0].state, 'pending')
  assert.deepEqual(checked.cost, { gpt: 2 })
  assert.match(checked.fingerprint, /^[a-f0-9]{64}$/)
  assert.equal(f.state.graphs.length, 0)
  assert.equal(f.approve(plan.id, 'bridge').code, 410)
  assert.deepEqual(f.approve(plan.id, 'bridge'), f.approve('p-0', 'bridge'))
  const snapshots = f.snapshots.length
  f.rules.seq = 2
  const { code, graph } = f.approve(plan.id, 'claude')
  assert.equal(code, 201)
  assert.deepEqual(f.get(plan.id, 'claude').rules, { mode: 'required', seq: 2 })
  assert.equal(f.get(plan.id, 'claude').fingerprint, checked.fingerprint)
  assert.deepEqual(f.snapshots.at(-1).plans[0].rules, { mode: 'required', seq: 2 })
  assert.equal(f.snapshots.length, snapshots + 1)
  assert.equal(f.snapshots.at(-1).plans[0].graphId, graph.id)
  assert.equal(f.snapshots.at(-1).graphs[0].id, graph.id)
  assert.equal(f.approve(plan.id, 'claude').graph.id, graph.id)
  const restarted = fixture(f.snapshots.at(-1))
  restarted.recoverOnStart()
  assert.equal(restarted.approve(plan.id, 'claude').graph.id, graph.id)
  assert.equal(restarted.state.graphs.length, 1)
})

test('[SIMULATED] graph cap or save failure leaves the plan checked, an existing key completes approval', () => {
  const f = fixture()
  const { plan } = f.create(body(), 'claude')
  f.finish()
  f.failSave(true)
  assert.throws(() => f.approve(plan.id, 'claude'), /disk/)
  assert.equal(f.state.graphs.length, 0)
  assert.equal(f.get(plan.id, 'claude').status, 'checked')
  f.failSave(false)
  const checked = f.get(plan.id, 'claude')
  const existing = f.graphs.create({ project: 'tech', nodes: checked.nodes, requestKey: `plan-${plan.id}` }, 'claude').graph
  const approved = f.approve(plan.id, 'claude')
  assert.equal(approved.code, 200)
  assert.equal(approved.graph.id, existing.id)
  assert.equal(f.state.graphs.length, 1)
  const g = fixture({}, { graphs: { create: () => ({ code: 429, error: 'Графы заняты.' }) } })
  const second = g.create(body(), 'claude').plan
  g.finish()
  assert.equal(g.approve(second.id, 'claude').code, 429)
  assert.equal(g.get(second.id, 'claude').status, 'checked')
})

test('[SIMULATED] approval retries with the graph ID published before a save error', () => {
  const f = fixture()
  const { plan } = f.create(body(), 'claude')
  f.finish()
  f.failSave('after-publish')
  assert.throws(() => f.approve(plan.id, 'claude'), /disk/)
  const published = f.snapshots.at(-1)
  assert.equal(published.plans[0].status, 'approved')
  assert.equal(f.state.graphs.length, 0)
  assert.equal(f.get(plan.id, 'claude').status, 'checked')

  f.failSave(false)
  const retry = f.approve(plan.id, 'claude')
  assert.equal(retry.code, 201)
  assert.equal(retry.graph.id, published.graphs[0].id)
  assert.equal(f.state.graphs.length, 1)
})

test('[SIMULATED] approval replay after history and tombstone eviction never launches a second graph', () => {
  const f = fixture()
  const { plan } = f.create(body(), 'claude')
  f.finish()
  const { graph } = f.approve(plan.id, 'claude')
  f.state.graphs.length = 0
  delete f.state.graphKeys[`claude|tech|plan-${plan.id}`]
  delete f.state.planKeys['claude|key']

  const replay = f.approve(plan.id, 'claude')
  assert.equal(replay.code, 200)
  assert.equal(replay.graph.id, graph.id)
  assert.equal(f.state.graphs.length, 0)

  f.state.plans.length = 0
  assert.equal(f.approve(plan.id, 'claude').code, 410)
  assert.equal(f.state.graphs.length, 0)
  assert.equal(f.launches.length, 1)
})

for (const [field, value, violation] of [
  ['ready', false, 'executor-unavailable'],
  ['canRead', false, 'no-project-rights'],
  ['remaining', 9, 'over-budget'],
]) {
  test(`[SIMULATED] approval rejects changed registry facts (${violation})`, () => {
    const f = fixture()
    const { plan } = f.create(body(), 'claude')
    f.finish()
    f.facts[field] = value
    assert.equal(f.approve(plan.id, 'claude').code, 409)
    assert.equal(f.get(plan.id, 'claude').status, 'rejected')
    assert.deepEqual(f.get(plan.id, 'claude').violations, [violation])
    assert.equal(f.state.graphs.length, 0)
  })
}

test('[SIMULATED] parallel plans share the executor budget', () => {
  const f = fixture()
  f.facts.remaining = 10
  const first = f.create(body('first'), 'claude').plan
  const second = f.create(body('second'), 'claude').plan
  const result = proposal()

  f.jobs.set('j-1', { final: true, ok: true, result })
  f.tick()
  assert.equal(f.get(first.id, 'claude').status, 'checked')
  assert.deepEqual(f.get(first.id, 'claude').cost, { gpt: 2 })

  f.finish(result)
  assert.deepEqual(f.launches[2].refine, [{ code: 'over-budget' }])
  f.finish(result)
  assert.equal(f.get(second.id, 'claude').status, 'rejected')
  assert.deepEqual(f.get(second.id, 'claude').violations, ['over-budget'])
  assert.equal(f.approve(first.id, 'claude').code, 201)
  assert.equal(f.state.graphs.length, 1)
})

test('[SIMULATED] approval rejects a changed fingerprint or revoked creator rights', () => {
  const f = fixture()
  const { plan } = f.create(body(), 'claude')
  f.finish()
  f.state.plans[0].proposalText = proposal({ goal: 'Другая цель.' })
  f.rules.seq = 2
  assert.deepEqual(f.approve(plan.id, 'claude').plan.violations, ['fingerprint-changed'])
  assert.deepEqual(f.get(plan.id, 'claude').rules, { mode: 'required', seq: 2 })
  const second = f.create(body('second'), 'claude').plan
  f.finish()
  f.denied.add('claude')
  f.rules.seq = 3
  assert.equal(f.approve(second.id, 'claude').code, 403)
  assert.equal(f.get(second.id, 'claude'), null)
  assert.deepEqual(f.state.plans[1].violations, ['no-project-rights'])
  assert.deepEqual(f.state.plans[1].rules, { mode: 'required', seq: 3 })
  assert.equal(f.state.graphs.length, 0)
})

test('[SIMULATED] violations trigger at most one refinement and the preview and stored proposal are bounded', () => {
  const f = fixture()
  const { plan } = f.create(body(), 'claude')
  f.finish(proposal({ criteria: '' }))
  assert.deepEqual(f.launches[1].refine, [{ code: 'no-criteria' }])
  f.finish('z'.repeat(PLAN_LIMITS.maxProposalChars + 1))
  f.tick()
  const rejected = f.get(plan.id, 'claude')
  assert.equal(rejected.status, 'rejected')
  assert.deepEqual(rejected.rules, { mode: 'required', seq: 1 })
  assert.deepEqual(rejected.violations, ['too-long'])
  assert.equal(rejected.preview.length, 300)
  assert.equal(f.state.plans[0].proposalText.length, PLAN_LIMITS.maxProposalChars)
  assert.equal(rejected.nodes, undefined)
  assert.equal(f.get(plan.id, 'bridge'), null)
  assert.equal(f.launches.length, 2)
  assert.equal(f.state.graphs.length, 0)
})

test('[SIMULATED] checked plans can be cancelled or expire at the deadline', () => {
  const f = fixture()
  const first = f.create(body(), 'claude').plan
  assert.equal(f.cancel(first.id), false)
  f.finish()
  f.rules.seq = 2
  assert.equal(f.cancel(first.id).status, 'cancelled')
  assert.deepEqual(f.snapshots.at(-1).plans[0].rules, { mode: 'required', seq: 2 })
  assert.equal(f.cancel(first.id), false)
  assert.equal(f.approve(first.id, 'claude').code, 409)
  const second = f.create(body('second'), 'claude').plan
  f.finish()
  f.rules.seq = 3
  f.advance(PLAN_LIMITS.ttlMs)
  assert.equal(f.approve(second.id, 'claude').code, 409)
  assert.equal(f.get(second.id, 'claude').status, 'expired')
  assert.deepEqual(f.get(second.id, 'claude').rules, { mode: 'required', seq: 3 })
  assert.equal(f.state.graphs.length, 0)
})

test('[SIMULATED] proposal failures, startup recovery and watchdog never relaunch a lost proposal', () => {
  const f = fixture()
  const lost = f.create(body(), 'claude').plan
  f.jobs.clear()
  const live = f.create(body('live'), 'claude').plan
  f.rules.seq = 2
  f.recoverOnStart()
  assert.deepEqual(f.get(lost.id, 'claude').violations, ['unknown-outcome'])
  assert.deepEqual(f.get(lost.id, 'claude').rules, { mode: 'required', seq: 2 })
  assert.equal(f.get(live.id, 'claude').status, 'proposing')
  f.tick()
  assert.equal(f.nudges(), 1)
  f.advance(30 * 60_000)
  f.rules.seq = 3
  f.tick()
  assert.deepEqual(f.get(live.id, 'claude').violations, ['proposal-timeout'])
  assert.deepEqual(f.get(live.id, 'claude').rules, { mode: 'required', seq: 3 })
  assert.deepEqual(f.cancelled, ['j-2'])
  const failed = f.create(body('failed'), 'claude').plan
  f.jobs.set('j-3', { final: true, ok: false })
  f.rules.seq = 4
  f.tick()
  assert.deepEqual(f.get(failed.id, 'claude').violations, ['proposal-failed'])
  assert.deepEqual(f.get(failed.id, 'claude').rules, { mode: 'required', seq: 4 })
  assert.equal(f.launches.length, 3)
})

test('[SIMULATED] finished plan history is bounded and pruned keys cannot launch again', () => {
  const f = fixture({}, { launchProposal: () => ({ error: 'unavailable' }) })
  for (let i = 0; i < 101; i++) assert.equal(f.create(body(`k${i}`), 'claude').code, 201)
  assert.equal(f.state.plans.length, 100)
  assert.equal(f.list('claude').length, 50)
  assert.deepEqual(f.snapshots.at(-1).plans.at(-1).violations, ['proposal-failed'])
  assert.deepEqual(f.snapshots.at(-1).plans.at(-1).rules, { mode: 'required', seq: 1 })
  assert.equal(f.create(body('k0'), 'claude').code, 409)
})

test('[SIMULATED] blocking rules reject both a fresh check and approval', () => {
  const f = fixture()
  const first = f.create(body(), 'claude').plan
  f.rules.reason = 'unavailable'
  f.finish()
  assert.deepEqual(f.get(first.id, 'claude').violations, ['rules-blocked'])
  assert.equal(f.get(first.id, 'claude').status, 'rejected')
  assert.equal(f.launches.length, 1)

  delete f.rules.reason
  const second = f.create(body('second'), 'claude').plan
  f.finish()
  assert.equal(f.get(second.id, 'claude').status, 'checked')
  f.rules.reason = 'unavailable'
  f.rules.seq = 2
  const result = f.approve(second.id, 'claude')
  assert.equal(result.code, 409)
  assert.deepEqual(result.plan.violations, ['rules-blocked'])
  assert.deepEqual(result.plan.rules, { mode: 'required', seq: 2 })
  assert.equal(f.state.graphs.length, 0)
})

test('[SIMULATED] proposal jobs and graph nodes cannot create plans or graphs', () => {
  const f = fixture()
  for (const kind of ['plan', 'graph']) {
    const caller = { id: 'claude', job: { [kind]: { id: 'x' } } }
    assert.equal(f.create(body(), caller).code, 403)
    assert.equal(f.graphs.create({ ...body(), nodes: [] }, caller).code, 403)
  }
})

const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
function section(start, end) {
  const offset = source.indexOf(start)
  const stop = source.indexOf(end, offset)
  assert.ok(offset >= 0 && stop > offset)
  return source.slice(offset, stop)
}
const send = (_res, status, data) => ({ status, data })
const deny = () => send(null, 403)
function request(method, value) {
  return { method, async *[Symbol.asyncIterator]() {
    if (value !== undefined) yield Buffer.from(JSON.stringify(value))
  } }
}

test('[SIMULATED HTTP] plan routes enforce authorization, record ownership, limits, and action body validation', async () => {
  const f = fixture()
  const dispatch = runInNewContext(
    section('function hasGraphFields', 'const registry = loadClients') +
    'async function dispatch(req, path, client, can, recheck, deny, caller = {}, keyed = true) {' +
    section("    if (path === '/api/plans' ||", "    const primaryGPT = path === '/api/jobs/gpt-primary'") +
    '}\n;dispatch',
    { plans: f, graphs: f.graphs, send, Buffer, res: null, hasRuleFields: body => Boolean(body?.rules), checkEmptyAction: async () => true },
  )
  const call = (method, client, value, path = '/api/plans', scopes = ['plans:create', 'graphs:create', 'jobs:code'], rechecked = true, caller = {}) => {
    const can = scope => scopes?.includes(scope)
    return dispatch(request(method, value), path, client, can,
      scope => can(scope) && (typeof rechecked === 'function' ? rechecked(scope) : rechecked), deny, caller)
  }
  for (const client of ['ui', 'dot-gateway', 'chatgpt-gateway', 'courier', 'job-1'])
    assert.equal((await call('POST', client, body(), '/api/plans', ['plans:create'])).status, 403)
  assert.equal((await call('POST', 'claude', body(), '/api/plans', ['jobs:create'])).status, 403)
  for (const path of ['/api/plans', '/api/graphs'])
    assert.equal((await call('POST', 'claude', body(), path, undefined, true, { job: { plan: { id: 'p-123' } } })).status, 403)
  assert.equal((await call('POST', 'claude', body(), '/api/plans', undefined, false)).status, 403)
  assert.equal((await call('POST', 'claude', 'x'.repeat(16384))).status, 413)
  assert.equal((await call('POST', 'claude', { goal: 'x' })).status, 400)
  assert.equal((await call('POST', 'claude', { ...body(), rules: true })).status, 400)
  assert.equal((await call('POST', 'claude', { ...body(), nested: [{ parentGraph: null }] })).status, 400)
  for (const field of ['plan', 'parentPlan'])
    assert.equal((await call('POST', 'claude', { ...body(), [field]: null }, '/api/graphs')).status, 400)
  const created = await call('POST', 'claude', body())
  assert.equal(created.status, 201)
  const path = `/api/plans/${created.data.id}`
  f.finish()
  assert.match((await call('GET', 'claude', undefined, path)).data.preview, /nodes/)
  assert.equal((await call('GET', 'bridge', undefined, path)).status, 404)
  assert.equal((await call('GET', 'bridge')).data.plans.length, 0)
  assert.equal((await call('POST', 'bridge', undefined, path + '/approve')).status, 410)
  assert.equal((await call('POST', 'bridge', undefined, path + '/cancel')).status, 404)
  for (const [method, suffix] of [['GET', ''], ['POST', '/approve'], ['POST', '/cancel']])
    assert.deepEqual(await call(method, 'bridge', undefined, path + suffix),
      await call(method, 'bridge', undefined, '/api/plans/p-0' + suffix))
  assert.equal((await call('POST', 'claude', 'x'.repeat(16384), path + '/cancel')).status, 413)
  assert.equal((await call('POST', 'claude', { graph: null }, path + '/approve')).status, 400)
  assert.equal((await call('POST', 'claude', body())).status, 200)
  assert.equal((await call('POST', 'claude', body('key', { goal: 'Другой.' }))).status, 409)
  for (let i = 1; i < PLAN_LIMITS.maxPending; i++)
    assert.equal((await call('POST', 'bridge', body(`k${i}`))).status, 201)
  assert.equal((await call('POST', 'bridge', body('extra'))).status, 429)
  const approvePath = path + '/approve'
  const planScope = ['plans:create']
  const graphScopes = [...planScope, 'graphs:create']
  assert.equal((await call('POST', 'claude', undefined, approvePath, planScope)).status, 403)
  assert.equal((await call('POST', 'claude', undefined, approvePath, graphScopes, scope => scope !== 'graphs:create')).status, 403)
  const stored = f.state.plans[0]
  const executor = stored.nodes[0].executor
  for (const codeExecutor of ['qwen', 'codex']) {
    stored.nodes[0].executor = codeExecutor
    assert.equal((await call('POST', 'claude', undefined, approvePath, graphScopes)).status, 403)
    assert.equal((await call('POST', 'claude', undefined, approvePath, undefined, scope => scope !== 'jobs:code')).status, 403)
  }
  stored.nodes[0].executor = executor
  assert.equal(f.state.graphs.length, 0)
  assert.equal(stored.status, 'checked')
  const approved = await call('POST', 'claude', undefined, path + '/approve', graphScopes)
  assert.equal(approved.status, 201)
  assert.equal((await call('POST', 'claude', {}, path + '/approve')).data.graph.id, approved.data.graph.id)
  assert.equal((await call('POST', 'claude', {}, path + '/cancel')).status, 409)
})

test('[SIMULATED HTTP] job creation rejects forged plan links', async () => {
  const post = runInNewContext('(async (req, client) => {' +
    section("    const primaryGPT = path === '/api/jobs/gpt-primary'", '    m = /^\\/api\\/jobs\\/(j-\\d{8}-[0-9a-f]{6})\\/cancel') + '})',
  { Buffer, send, deny, can: () => true, path: '/api/jobs', res: null, hasRuleFields: () => false })
  for (const fields of [{ plan: null }, { parentPlan: null }, { nested: [{ plan: {} }] }]) {
    const req = request('POST', { type: 'text', ...fields })
    assert.equal((await post(req, 'claude')).status, 400)
    assert.equal((await post(req, 'chatgpt-gateway')).status, 403)
  }
})

test('[SIMULATED adapters] proposer uses the registry catalogue and saves a read-only GPT job with its plan', () => {
  const state = { jobs: [], plans: [], graphs: [] }
  const snapshots = []
  const agents = {
    gpt: { id: 'gpt', role: 'Текст', kinds: ['text', 'analyze'], run() {}, capabilities: ['text'] },
    codex: { id: 'codex', role: 'Ревью', kinds: ['review'], code() {} },
    dot: { id: 'dot', role: 'Закрытый проект', kinds: ['research'], run() {} },
  }
  let remaining = 12
  let reason
  const adapter = runInNewContext(
    section('function localRunContext(', 'function writeAnswer(') +
    section('function createTextJob(', 'function createJob(') +
    section('function planContext(', 'const plans = createPlanRunner') + '\n;({ launchPlanProposal, planContext, localRunContext })', {
      state, save: () => snapshots.push(structuredClone(state)), now: () => new Date().toISOString(),
      byId: id => agents[id], kindOrder: () => ['codex'], graphExecutors: ['gpt', 'qwen', 'dot', 'codex'], CODE_RESERVE: 8, PLAN_LIMITS,
      DAILY_UNIT: { text: 'text-tasks', code: 'code-attempts' }, DAILY_TEXT: 30, today: () => 'today', codeToday: () => 0,
      rules: { canReadProject: (_job, id) => id !== 'dot', status: () => ({ mode: 'required', seq: 7, reason }), check() {} },
      routingView: agent => ({
        descriptor: { categories: agent.kinds, execution: { mode: 'auto' } },
        hold: null, status: 'ready', limits: { daily: [{ unit: 'text-tasks', remaining }] },
      }),
      queueFields: job => ({ project: job.project }), initializeJob: () => true, holdOf: () => null,
      memoryRefsOf: () => [], memoryPackOf: () => '', setImmediate() {}, pump() {},
      randomBytes: () => Buffer.alloc(3), buildProposalTask,
    },
  )
  const plan = { id: 'p-123', owner: 'claude', ...body() }
  state.plans.push(plan)
  const { jobId } = adapter.launchPlanProposal(plan)
  assert.equal(snapshots[0].plans[0].jobId, jobId)
  const [job] = snapshots[0].jobs
  assert.deepEqual(job.plan, { id: plan.id })
  assert.equal(job.agent, 'gpt')
  assert.equal(job.project, 'tech')
  assert.equal(job.readOnly, true)
  assert.equal(adapter.localRunContext(job, {}).toolsDisabled, true)
  assert.equal(adapter.localRunContext({}, {}).toolsDisabled, undefined)
  assert.match(job.task, /gpt — Текст, текст, анализ; codex — Ревью, ревью/)
  assert.doesNotMatch(job.task, /Закрытый проект/)
  assert.equal(adapter.planContext('tech', plan.id).executors.gpt.remaining, 12)
  assert.equal(adapter.planContext('tech', plan.id).rules.mode, 'required')
  assert.equal(adapter.planContext('tech', plan.id).rules.seq, 7)
  state.plans.push({ id: 'p-456', status: 'checked', checkedAt: new Date().toISOString(), cost: { gpt: 2 } })
  assert.equal(adapter.planContext('tech', plan.id).executors.gpt.remaining, 10)

  remaining = 1
  const next = { ...plan, id: 'p-789', jobId: null }
  state.plans = [next]
  assert.equal(adapter.planContext('tech', next.id).executors.gpt.remaining, 1)
  assert.equal(adapter.launchPlanProposal(next).error, 'proposal-failed')
  assert.equal(next.jobId, null)
  assert.equal(state.jobs.length, 1)

  remaining = 9
  for (const status of ['queued', 'running']) {
    state.jobs[0].status = status
    assert.equal(adapter.launchPlanProposal(next).error, 'proposal-failed')
    assert.equal(next.jobId, null)
    assert.equal(state.jobs.length, 1)
  }
  state.jobs[0].status = 'done'
  assert.ok(adapter.launchPlanProposal(next).jobId)
  assert.equal(state.jobs.length, 2)
  reason = 'unavailable'
  assert.ok(Object.values(adapter.planContext('tech', next.id).executors).every(executor => !executor.ready))
})
