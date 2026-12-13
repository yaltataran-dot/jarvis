import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, lstatSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { createLifecycle, setState } from '../jobLifecycle.mjs'
import { expireJob, queueFields, recoverLease } from '../jobQueue.mjs'
import { memoryPackOf, memoryRefsOf } from '../jobMemory.mjs'
import { scoreHelper, visibleHelperStats } from '../scoring.mjs'
import * as router from '../router.mjs'

const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
function section(start, end) {
  const offset = source.indexOf(start)
  const stop = source.indexOf(end, offset)
  assert.ok(offset >= 0 && stop > offset)
  return source.slice(offset, stop)
}

const json = value => JSON.parse(JSON.stringify(value))
const at = '2026-12-10T12:00:00.000Z'
const inbox = 'a'.repeat(24)
const create = { inbox }
const send = (_res, status, data) => ({ status, data: json(data) })
const deny = () => ({ status: 403 })

// Execute the server's own functions with an isolated state and adapter boundary.
function fixture({ utc = false } = {}) {
  let time = at
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [time])) }
    static now() { return Date.parse(time) }
  }
  const ids = ['codex', 'antigravity', 'qwen', 'manual']
  const AGENTS = ids.map(id => ({
    id, title: id, delegation: ['code'], code() {},
    status() { assert.fail('Routing must not query adapter status') },
  }))
  const state = { jobs: [], agents: {}, daily: {}, dailyText: {} }
  const used = {}
  const denied = new Set()
  const byId = id => AGENTS.find(a => a.id === id)
  const holdOver = hold => Date.parse(hold.until) <= Clock.now()
  const rules = { canReadProject: (_job, id) => !denied.has(id) && !denied.has(`${_job.project}:${id}`) }
  const registrySource = readFileSync(new URL('../registry.mjs', import.meta.url), 'utf8')
  const projectLimits = runInNewContext(registrySource.replace(/^import .*\n/, '').replace(/^export /gm, '') + '\nprojectLimits')
  const context = {
    ...router, syncDirectory: () => {}, memoryPackOf, memoryRefsOf, createHash, lstatSync, readdirSync, readlinkSync, Date: Clock, state, AGENTS, byId, holdOver, rules, projectLimits, queueFields,
    LOCAL_MODELS: [{ id: 'qwen', lead: ['docs', 'analyze'] }, { id: 'manual', backup: ['review'] }], process: { env: { HUB_DAILY_CODE_AGY: '40' } },
    descriptorOf: a => ({
      id: a.id, label: a.id, connection: { type: 'cli' }, execution: { mode: a.id === 'manual' ? 'manual' : 'auto' },
      categories: a.id === 'qwen' ? ['docs', 'analyze'] : ['code', 'fix', 'test', 'review', 'docs', 'analyze'],
      security: a.id === 'qwen' ? [] : ['sandboxed'], tools: [], limits: { unit: 'code-attempts', perDay: 40, timezone: 'UTC' },
      slot: a.id === 'manual' ? null : a.id,
    }),
    toolRunning: new Set(), running: new Map(), outcomeStats: { helperStats: id => context.stats[id] }, stats: {},
    shuttingDown: false, ...(!utc ? { codeToday: id => used[id] ?? 0 } : {}), codeTimezone: () => 'UTC',
    DAILY_UNIT: { code: 'code-attempts', text: 'text-tasks', images: 'images' }, DAY_TIMEZONE: 'UTC',
    DAILY_IMAGES: 20, DAILY_TEXT: 30, today: () => at.slice(0, 10),
    nextQueued: (jobs, eligible) => jobs.find(eligible),
    DATA: 'data', TEAM_IN: 'in', join, now: () => time, log() {}, save() {},
    readFileSync: path => path.endsWith('manifest.json') ? '{"files":[]}' : 'A sufficiently long development task',
    statSync: () => ({ isDirectory: () => true }),
    mkdirSync() {}, renameSync() {}, writeFileSync() {}, rmSync() {}, initializeJob: () => true,
    randomBytes: () => Buffer.from([(state.jobs.length + 1), 0, 0]), setImmediate() {}, pump() {}, hasRuleFields: () => false,
    fromLegacy: () => ({}), phaseOf: () => null, busyJob: () => false, queueSummary: () => null,
    safeErrorCode: kind => kind === 'limit' ? kind : 'other',
  }
  const api = runInNewContext([
    section('const CODE_KINDS', '/** Where finished pictures'),
    section('function holdOf(', '/** The hold for what'),
    section('function registryCounters', 'async function registryView'),
    ...(utc ? [section('function codeToday', 'const codeAgents')] : []),
    section('const codeAgents', 'const send ='),
    section('function memoryFor(', 'const textBackupHolds'),
    section('function publicJob(', 'const COORDINATOR_LIMIT'),
    '({ createCodeJob, codeJobFor, codeBackup, codeRouting, runCode, publicJob, kindOrder, planCodeRoute, codePrompt })',
  ].join('\n'), context)
  return { ...api, context, state, used, denied, setTime: value => { time = value } }
}

test('scenario 1 [REAL] an explicitly selected simple helper gets the job', () => {
  const f = fixture()
  const { job } = f.createCodeJob({ ...create, kind: 'docs', only: ['qwen'] })
  assert.deepEqual(json(job.order), ['qwen'])
  assert.equal(f.codeJobFor(f.context.byId('qwen')), job)
  assert.deepEqual(json(f.publicJob(job).route), { chosen: 'qwen', promoted: null, skipped: [], handoffs: [] })
})

test('scenario 5 [REAL] automatic choice promotes on history, drops permanent skips and retains temporary skips', () => {
  const f = fixture()
  f.state.agents.antigravity = { hold: { kind: 'limit' } }
  const { job } = f.createCodeJob({ ...create, kind: 'review' })
  assert.deepEqual(json(job.order), ['codex', 'antigravity'])
  assert.deepEqual(json(job.route.skipped), [{ id: 'antigravity', reason: 'hold' }, { id: 'manual', reason: 'not-auto' }])
  assert.equal(f.createCodeJob({ ...create, kind: 'review', only: ['manual'] }).code, 400)
  f.state.agents.codex = { hold: { kind: 'limit' } }
  assert.equal(f.createCodeJob({ ...create, kind: 'review' }).code, 503)
  f.state.agents = {}
  f.context.stats.antigravity = { categories: { review: { failure: { count: 5 } } } }
  f.context.stats.codex = { categories: { review: { success: { count: 5 } } } }
  assert.equal(f.createCodeJob({ ...create, kind: 'review' }).job.route.promoted, 'codex')
})

test('[REAL] priority 0 waits at the reserve boundary and becomes eligible when attempts return', () => {
  const f = fixture()
  const codex = f.context.byId('codex')
  f.used.codex = 32
  const { job } = f.createCodeJob({ ...create, only: ['codex'] }, 'claude', { priority: 0 })
  assert.equal(job.route.skipped[0].reason, 'reserve')
  assert.equal(job.status, 'queued')
  assert.equal(f.codeJobFor(codex), null)
  for (const priority of [1, 2]) {
    const normal = f.createCodeJob({ ...create, only: ['codex'] }, 'claude', { priority }).job
    assert.equal(f.codeJobFor(codex), normal)
    normal.status = 'done'
  }
  f.used.codex--
  assert.equal(f.codeJobFor(codex), job)
  f.used.codex++
  assert.equal(f.codeJobFor(codex), null)
})

for (const kind of ['limit', 'down']) {
  test(`scenario 9 [SIMULATED ${kind}] backup preserves writes, avoids tried helpers and rechecks memory`, async t => {
    const f = fixture()
    const { job } = f.createCodeJob({ ...create, kind: kind === 'limit' ? 'fix' : 'test',
      memoryRefs: ['knowledge#12'], memoryPack: 'scoped memory', memoryAudience: 'codex',
    })
    const dir = mkdtempSync(join(process.cwd(), 'routing-work-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const work = join(dir, 'jobs', job.id, 'work')
    const file = join(work, 'sample.txt')
    mkdirSync(work, { recursive: true })
    writeFileSync(file, 'original')
    Object.assign(f.context, { DATA: dir, readFileSync, safeErrorCode: kind => kind })
    Object.assign(job, { status: 'running', agent: 'codex' })
    const res = { kind, error: 'private provider diagnostic', text: 'partial output' }
    const transitions = []
    Object.assign(f.context, {
      observeResult: (_job, _id, _channel, _observation, call) => call(),
      launchWithRules: (_job, _id, _channel, call) => call({}),
      rulePrompt: (_delivery, prompt) => ({ prompt }), localRunContext: () => ({}), executionExpired: () => false,
      countCodeAttempt() {}, recordResult() {}, holdFor: () => ({ kind: 'limit' }),
      setState(job, status, ctx) { transitions.push(ctx); job.status = status; return true },
    })
    f.context.byId('codex').code = async ({ prompt }) => {
      assert.match(prompt, /scoped memory/)
      writeFileSync(file, 'first helper edit')
      return res
    }
    f.denied.add('antigravity')
    assert.equal(f.codeBackup(job, 'codex'), null)
    f.denied.clear()
    job.tried.push({ agent: 'antigravity' })
    assert.equal(f.codeBackup(job, 'codex'), null)
    job.tried.length = 0
    await f.runCode(job)
    assert.equal(job.status, 'queued')
    assert.equal(job.agent, null)
    assert.equal(job.handoffAt, at)
    assert.equal(f.codeJobFor(f.context.byId('antigravity')), job)
    assert.equal(job.partial, '[codex] partial output')
    assert.equal(job.partialWrites, true)
    assert.equal(job.tried[0].partialWrites, true)
    assert.equal(f.publicJob(job).partialWrites, true)
    assert.equal(readFileSync(file, 'utf8'), 'first helper edit')
    delete f.state.agents.codex
    assert.equal(f.codeJobFor(f.context.byId('codex')), null)
    assert.equal(f.codeBackup(job, 'antigravity'), null)
    job.tried.push({ agent: 'antigravity' })
    const backupPrompt = () => f.codePrompt(job, [], f.context.byId('antigravity'))
    assert.match(backupPrompt(), /Check their current state.*do not redo/)
    assert.doesNotMatch(backupPrompt(), /scoped memory|partial output/)
    job.memoryAudience = 'antigravity'
    assert.match(backupPrompt(), /scoped memory/)
    f.denied.add('antigravity')
    assert.doesNotMatch(backupPrompt(), /scoped memory/)
    assert.equal(transitions[0].intermediate, res.text)
    const route = json(f.publicJob(job).route)
    assert.deepEqual(route.handoffs, [{ from: 'codex', to: 'antigravity', reason: kind, at }])
    assert.ok(!JSON.stringify(route).includes(res.error))
  })
}

function preview(f, canView = () => true) {
  const get = runInNewContext('(url => { const path = url.pathname;' +
    section("    if (req.method === 'GET' && path === '/api/route')", "    if (req.method === 'GET' && path === '/api/auth/failures')") + '})', {
    req: { method: 'GET' }, res: null, can: scope => scope === 'view' && canView(), send, deny,
    kindOrder: f.kindOrder,
    planCodeRoute: f.planCodeRoute, PROJECTS: router.PROJECTS,
  })
  return query => get(new URL('/api/route?' + query, 'http://hub'))
}

test('[REAL] GET /api/route uses view scope, reports reserve and does not lift expired holds', () => {
  const f = fixture()
  f.state.agents.codex = { hold: { kind: 'limit', until: '2026-12-09T12:00:00Z' } }
  f.used.codex = 32
  let allowed = false
  const request = preview(f, () => allowed)
  assert.equal(request('kind=code').status, 403)
  allowed = true
  const before = json(f.state)
  assert.equal(request('kind=code').data.chosen, 'codex')
  assert.deepEqual(request('kind=code&priority=0').data.skipped, [{ id: 'codex', reason: 'reserve' }])
  assert.equal(request('kind=constructor').status, 404)
  assert.equal(request('kind=code&priority=3').status, 400)
  assert.deepEqual(json(f.state), before)
  f.context.byId('codex').canRun = () => false
  const { job } = f.createCodeJob(create)
  assert.deepEqual(json(job.order), ['antigravity', 'codex'])
  assert.deepEqual(json(job.route.skipped), [{ id: 'codex', reason: 'unavailable' }])
})

test('[REAL] bridge text and code require a project for attached memory', async () => {
  const replies = []
  const created = []
  const f = fixture()
  const post = runInNewContext('(async (req, client, keyed) => {' +
    section("    const primaryGPT = path === '/api/jobs/gpt-primary'", '    m = /^\\/api\\/jobs\\/(j-\\d{8}-[0-9a-f]{6})\\/cancel') + '})', {
    ...router, Buffer, path: '/api/jobs', res: null, can: () => true, recheck: () => true,
    deny() { replies.push(deny()) },
    send(...args) { replies.push(send(...args)) },
    state: { jobs: [] }, findRequestJob: () => null, hasRuleFields: () => false,
    byId: () => null, memoryRefsOf, canReadJobProject: () => true, rules: f.context.rules,
    jobForCaller: job => job.type === 'code' ? f.publicJob(job) : job,
    createJob: ({ queue }) => ({ job: created[created.push(queueFields(queue)) - 1] }),
    validateBridgeCodeBody: body => ({ ok: true, task: body.task, kind: 'review' }),
    buildReviewInbox: () => inbox, join, REVIEW_ROOT: 'review', TEAM_IN: 'in', rmSync() {},
    createCodeJob(body, by, queue) {
      const result = f.createCodeJob(body, by, queue)
      if (result.job) created.push(result.job)
      return result
    },
  })
  async function request(body, client = 'bridge', keyed = true) {
    await post({ method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } }, client, keyed)
    return replies.at(-1)
  }
  for (const type of ['code', 'text']) {
    for (const memory of [{ memoryRefs: ['knowledge#12'] }, { memoryPack: 'memory' }]) {
      assert.deepEqual(await request({ type, ...memory }), {
        status: 422, data: { error: 'Уточните проект', needsProject: true, candidates: [...router.PROJECTS] },
      })
    }
  }
  assert.equal(created.length, 0)
  const code = await request({ type: 'code', project: 'jarvis', memoryRefs: ['knowledge#12', 'invalid'],
    memoryPack: 'scoped\u0000memory', memoryAudience: 'codex' })
  assert.equal(code.data.project, 'jarvis')
  assert.equal(Object.hasOwn(code.data, 'memoryRefs'), false)
  assert.equal(Object.hasOwn(f.publicJob(created[0]), 'memoryRefs'), false)
  f.denied.add('yug-transfer:bridge')
  for (const type of ['code', 'text']) {
    assert.equal((await request({ type, project: 'yug-transfer', memoryPack: 'memory' })).status, 403)
  }
  assert.equal(created.length, 1)
  const optIn = { ...create, type: 'code', kind: 'docs', only: ['qwen'], priority: 2, allowLocalFallback: true }
  const bridgeOptIn = await request(optIn)
  assert.equal(bridgeOptIn.status, 403)
  assert.match(bridgeOptIn.data.error, /allowLocalFallback.*graphs:control/)
  assert.equal(created.length, 1)
  assert.equal((await request(optIn, 'claude', false)).status, 400)
  assert.equal((await request(optIn, 'claude')).data.route.chosen, 'qwen')
  assert.deepEqual(json(created[0].memoryRefs), ['knowledge#12'])
  assert.equal(created[0].memoryPack, 'scoped memory')
  assert.equal(created[0].memoryAudience, 'codex')
  assert.equal((await request({ type: 'text', project: 'helpers', memoryPack: 'memory' })).data.project, 'helpers')
  assert.equal((await request({ type: 'text' })).data.project, 'tech')
  assert.equal((await request({ type: 'text', memoryRefs: ['knowledge#12'] }, 'claude')).data.project, 'tech')
})

test('[SIMULATED clock, REAL routing] the Codex reserve resets at UTC midnight', () => {
  const f = fixture({ utc: true })
  const codex = f.context.byId('codex')
  f.state.dailyCodeUtc = { '2026-12-10': 32 }
  f.setTime('2026-12-10T21:00:00.000Z')
  const { job } = f.createCodeJob({ ...create, only: ['codex'] }, 'claude', { priority: 0 })
  assert.equal(job.route.chosen, null)
  assert.deepEqual(json(job.route.skipped), [{ id: 'codex', reason: 'reserve' }])
  f.setTime('2026-12-10T23:59:59.999Z')
  assert.equal(f.codeJobFor(codex), null)
  f.setTime('2026-12-11T00:00:00.000Z')
  assert.equal(f.codeJobFor(codex), job)
})

test('[SIMULATED clock, REAL lifecycle] a queued handoff expires after a fresh wait window', t => {
  const dir = mkdtempSync(join(process.cwd(), 'routing-lifecycle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lifecycle = createLifecycle(dir)
  const changeState = (job, status, context) => setState(job, status, { ...context, lifecycle })
  const originalDeadline = '2026-12-10T11:00:00.000Z'
  const queued = { id: 'j-20261210-000001', type: 'code', status: 'queued', deadlineAt: originalDeadline, items: [{ status: 'queued' }] }
  assert.equal(expireJob(queued, '2026-12-10T10:59:59.999Z', changeState), false)
  assert.equal(expireJob(queued, originalDeadline, changeState), true)
  assert.equal(queued.lifecycle.state, 'TIMEOUT')
  assert.doesNotMatch(queued.note, /после передачи/)

  for (const [type, end] of [['code', '2026-12-11T12:00:00.000Z']]) {
    const job = {
      id: type === 'code' ? 'j-20261210-000002' : 'j-20261210-000003',
      type, status: 'queued', deadlineAt: originalDeadline,
      handoffAt: at, acceptedAt: '2026-12-10T10:00:00.000Z', items: [{ status: 'queued' }],
    }
    const before = new Date(Date.parse(end) - 1).toISOString()
    assert.equal(expireJob(job, before, changeState), false)
    assert.equal(expireJob(job, end, changeState), true)
    assert.equal(job.lifecycle.state, 'TIMEOUT')
    assert.equal(job.lifecycle.reason, 'deadline')
    assert.match(job.note, /после передачи/)
    assert.equal(job.items[0].error, job.note)
    assert.equal(job.finishedAt, end)
  }
  // Text handover (GPT <-> Dot) keeps its older rule: an accepted text job has no start deadline, handoffAt or not.
  const text = { id: 'j-20261210-000003', type: 'text', status: 'queued', deadlineAt: originalDeadline, handoffAt: at,
    acceptedAt: '2026-12-10T10:00:00.000Z', items: [{ status: 'queued' }] }
  assert.equal(expireJob(text, '2027-01-01T00:00:00.000Z', changeState), false)
})

test('[REAL] route preview matches code creation across routing inputs', () => {
  const cases = [
    { body: { kind: 'docs', only: ['qwen'] }, chosen: 'qwen' },
    { body: { kind: 'analyze', prefer: 'qwen', readOnly: true }, chosen: 'qwen' },
    { body: { kind: 'analyze', prefer: 'qwen' }, chosen: 'antigravity' },
    { body: { kind: 'code', only: ['qwen'] }, status: 400 },
    { body: { prefer: 'antigravity', only: ['codex', 'antigravity'] }, chosen: 'antigravity' },
    { setup: f => { f.used.codex = 40 }, chosen: 'antigravity', skip: 'limit' },
    {
      setup: f => { f.context.byId('codex').canRun = () => false },
      chosen: 'antigravity', skip: 'unavailable',
    },
    {
      setup: f => { f.state.agents.codex = { hold: { kind: 'limit' } } },
      chosen: 'antigravity', skip: 'hold',
    },
    {
      setup: f => { f.used.codex = 32 },
      body: { only: ['codex'] }, queue: { priority: 0 }, chosen: null, skip: 'reserve',
    },
    {
      setup: f => { f.denied.add('helpers:codex') },
      queue: { project: 'helpers' }, chosen: 'antigravity', skip: 'no-rights',
    },
  ]
  for (const { setup, body = {}, queue = {}, chosen, status = 200, skip } of cases) {
    const f = fixture()
    setup?.(f)
    const query = new URLSearchParams({ kind: 'code', ...body, ...queue })
    if (body.readOnly) query.set('readOnly', '1')
    const result = preview(f)(query)
    const created = f.createCodeJob({ ...create, ...body }, 'claude', queue)
    assert.equal(result.status, status, query.toString())
    if (status !== 200) {
      assert.equal(created.code, result.status)
      assert.equal(created.error, result.data.error)
      continue
    }
    const { job } = created
    assert.equal(job.project, queue.project ?? 'tech')
    assert.equal(result.data.chosen, chosen)
    assert.equal(result.data.chosen, job.route.chosen)
    assert.equal(result.data.promoted, job.route.promoted)
    assert.deepEqual(result.data.order, json(job.order))
    assert.deepEqual(result.data.skipped, json(job.route.skipped))
    if (skip) assert.deepEqual(result.data.skipped, [{ id: 'codex', reason: skip }])
  }
})


test('[REAL] text delivery checks the pack audience and the rights for the job project', () => {
  const rules = { canReadProject: (job, id) => !(job.project === 'helpers' && id === 'gpt') }
  const memoryFor = runInNewContext(section('function memoryFor(', 'const textBackupHolds') + '\nmemoryFor', { rules })
  const job = { project: 'tech', memoryAudience: 'gpt', memoryPack: 'scoped memory' }
  assert.equal(memoryFor(job, 'gpt'), job.memoryPack)
  assert.equal(memoryFor(job, 'dot'), '')
  assert.equal(memoryFor({ ...job, project: 'helpers' }, 'gpt'), '')
})

test('[REAL] GET /api/overview scores only jobs visible to each reader', () => {
  const f = fixture()
  f.denied.add('helpers:bridge')
  const jobs = (project, result, seconds, fields = {}) => Array.from({ length: 5 }, (_, i) => ({
    id: project + i, agent: 'codex', by: 'jarvis', project, type: 'code', ...fields,
    lifecycle: { state: result === 'done' ? 'COMPLETED' : 'FAILED', attempt: 1 },
    tried: [{ agent: 'codex', result, seconds, at }],
  }))
  f.state.jobs.push(...jobs('tech', 'done', 2), ...jobs('helpers', 'failed', 50),
    ...jobs('jarvis', 'done', 12, { by: 'claude', graph: {} }))
  f.state.agents.codex = { hold: { kind: 'limit', at, until: '2026-12-10T13:00:00Z' } }
  Object.assign(f.context, {
    send, deny, can: scope => scope === 'jobs:read', res: null, scoreHelper, visibleHelperStats, MAX_ATTEMPTS: 4, KEEP_JOBS: 100,
    STATES: ['CREATED', 'COMPLETED', 'FAILED'], TERMINAL: ['COMPLETED', 'FAILED'], recoveryWarnings: [],
    lifecycle: { overviewEntries: (_visible, includeOrphans) => includeOrphans ? [{ event: 'orphan', job: 'orphan-id', to: 'CREATED' }] : [] },
  })
  f.context.rules.status = () => ({ mode: 'active' })
  const overview = runInNewContext([
    section('const COORDINATOR_LIMIT', '/**'),
    section('function canReadJobProject(', 'const registry ='),
    "(client, keyed, caller = {}) => { const req = { method: 'GET' }, path = '/api/overview';" +
      section('    const visible = ', '    const visibleNotice =') +
      section("    if (req.method === 'GET' && path === '/api/overview')", '    const historyPath') + '}',
  ].join('\n'), f.context)
  const bridge = overview('bridge', true)
  const claude = overview('claude', true)
  const unkeyed = overview('claude', false)
  assert.deepEqual(claude.data.needsOwner, [{ job: 'orphan-id', reason: 'orphan' }])
  for (const result of [bridge, unkeyed, overview('ui', true), overview('claude', true, { kind: 'job' })]) {
    assert.deepEqual(result.data.needsOwner, [])
  }
  const agent = result => result.data.agents.find(agent => agent.id === 'codex')
  assert.equal(bridge.status, 200)
  assert.deepEqual(bridge.data.counts.byState, { CREATED: 0, COMPLETED: 5, FAILED: 0 })
  assert.deepEqual(claude.data.counts.byState, { CREATED: 0, COMPLETED: 10, FAILED: 5 })
  assert.deepEqual(agent(bridge).score, { quality: 1, speedMs: 2000, cost: 'quota' })
  assert.deepEqual(agent(claude).score, { quality: 10 / 15, speedMs: 7000, cost: 'quota' })
  assert.deepEqual(agent(unkeyed).score, { quality: 0.5, speedMs: 2000, cost: 'quota' })
  assert.equal(agent(bridge).hold, null)
})

test('[FAKE clock] timed hold preserves preferred order without polling or writing each tick', async () => {
  const f = fixture()
  const until = '2026-12-10T13:00:00Z'
  f.state.agents.codex = { hold: { kind: 'limit', until } }
  const codex = f.context.byId('codex')
  const backup = f.context.byId('antigravity')
  const calls = []
  codex.canRun = () => { calls.push('poll'); return true }
  f.context.save = () => calls.push('save')
  f.context.log = () => calls.push('log')
  const { job } = f.createCodeJob({ ...create, prefer: 'codex' })
  calls.length = 0
  assert.deepEqual(json(job.order), ['codex', 'antigravity'])
  f.context.rules.status = () => ({})
  Object.assign(f.context, { watchdog() {}, rulesBlocked() {}, expireJob: () => false,
    setState: () => assert.fail('Unexpected queue transition'), dotBackupDenied: () => false, textBackup: () => null,
  })
  // Keep the alternate slot busy to observe multiple idle queue ticks.
  f.context.running.set(backup.id, { jobId: 'other' })
  const pump = runInNewContext([
    section('function holdOf(', '/** The hold for what'),
    section('let pumping = false', '/** A text task'),
    'pump',
  ].join('\n'), { ...f.context, codeJobFor: f.codeJobFor })
  for (const tick of ['12:01', '12:30', '12:59']) {
    f.setTime(`2026-12-10T${tick}:00Z`)
    await pump()
    assert.equal(f.codeJobFor(codex), null)
  }
  assert.deepEqual(calls, [])
  f.context.running.clear()
  f.setTime(until)
  assert.equal(f.codeJobFor(backup), null)
  assert.equal(f.codeJobFor(codex), job)
})

test('[REAL] handoff cap and tried list prevent further backups; priority zero preserves reserve', () => {
  const f = fixture()
  const { job } = f.createCodeJob(create, 'claude', { priority: 0 })
  job.tried.push({ agent: 'codex', result: 'down' })
  f.used.antigravity = 32
  assert.equal(f.codeBackup(job, 'codex'), null)
  f.used.antigravity--
  assert.equal(f.codeBackup(job, 'codex').id, 'antigravity')
  job.route.handoffs = [{ from: 'one', to: 'two' }, { from: 'two', to: 'three' }, { from: 'three', to: 'codex' }]
  assert.equal(f.codeBackup(job, 'codex'), null)
  job.route.handoffs.pop()
  assert.equal(f.codeBackup(job, 'codex').id, 'antigravity')
  job.tried.push({ agent: 'antigravity', result: 'limit' })
  assert.equal(f.codeBackup(job, 'antigravity'), null)
})

test('[REAL] queued critical handoff cannot dispatch to newly reachable lower-quality or local helpers', () => {
  const f = fixture()
  const { job } = f.createCodeJob({ ...create, kind: 'docs', only: ['codex', 'qwen'], critical: true })
  const lower = f.context.byId('antigravity')
  const local = f.context.byId('qwen')
  const stats = (success, failure) => ({ categories: { docs: { success: { count: success }, failure: { count: failure } } } })
  f.context.stats.codex = stats(5, 0)
  f.context.stats.antigravity = stats(3, 2)
  f.context.stats.qwen = stats(5, 0)
  job.order.push(lower.id)
  job.tried.push({ agent: 'codex', result: 'down' })
  job.route.handoffs = [{ from: 'codex', to: 'unavailable' }]
  assert.equal(f.codeBackup(job, 'codex'), null)
  assert.equal(f.codeJobFor(local), null)
  assert.equal(f.codeJobFor(lower), null)
  f.context.stats.antigravity = stats(5, 0)
  assert.equal(f.codeJobFor(lower), job)
})

test('an expired code write goes to review and preserves the tried helper', () => {
  const job = {
    type: 'code', kind: 'fix', agent: 'codex', status: 'running', lifecycle: { state: 'RUNNING', attempt: 1 },
    tried: [{ agent: 'codex' }], items: [{ status: 'running' }],
  }
  assert.equal(recoverLease(job, at, (target, status, context) => {
    Object.assign(target, { status, lifecycle: context })
    return true
  }), true)
  assert.equal(job.lifecycle.state, 'REVIEW')
  assert.deepEqual(job.tried, [{ agent: 'codex' }])
})

test('job pruning keeps unresolved reviews beyond the recency limit', () => {
  const review = { status: 'interrupted', lifecycle: { state: 'REVIEW' } }
  const cancelled = { status: 'cancelled', lifecycle: { state: 'CANCELLED' } }
  const recent = { status: 'done' }
  const state = { jobs: [review, cancelled, recent], graphs: [], plans: [] }
  runInNewContext(section('const recent = new Set(state.jobs.slice(-KEEP_JOBS))', '          try { save() }'), {
    state, KEEP_JOBS: 1, busyJob: () => false,
  })
  assert.deepEqual(json(state.jobs), [review, recent])
})

test('critical first attempts wait for their preferred helper through hold and busy states', () => {
  for (const options of [{ priority: 2 }, { critical: true }]) {
    const f = fixture()
    const { priority, critical } = options
    const codex = f.context.byId('codex')
    const backup = f.context.byId('antigravity')
    const local = f.context.byId('qwen')
    const until = '2026-12-10T12:05:00Z'
    f.state.agents.codex = { hold: { kind: 'limit', until } }
    const { job } = f.createCodeJob({ ...create, kind: 'analyze', readOnly: true, prefer: 'codex',
      only: ['codex', 'antigravity', 'qwen'], critical }, 'claude', { priority })
    assert.equal(job.status, 'queued')
    assert.ok(job.order.includes(backup.id) && job.order.includes(local.id))
    assert.equal(job.route.chosen, null)
    assert.equal(f.codeJobFor(codex), null)
    assert.equal(f.codeJobFor(backup), null)
    assert.equal(f.codeJobFor(local), null)

    f.setTime(until)
    f.context.running.set(codex.id, { jobId: 'other' })
    assert.equal(f.codeJobFor(backup), null)
    assert.equal(f.codeJobFor(local), null)
    f.context.running.clear()
    assert.equal(f.codeJobFor(codex), job)
  }
})

for (const failure of ['before fingerprint', 'after fingerprint', 'adapter throw']) {
  test(`unknown code outcome after ${failure} goes to review without handoff`, async () => {
    const f = fixture()
    const { job } = f.createCodeJob({ ...create, kind: 'fix' })
    Object.assign(job, { agent: 'codex', status: 'running' })
    let launched = false
    Object.assign(f.context, {
      lstatSync() {
        if (failure === 'before fingerprint' || (failure === 'after fingerprint' && launched)) throw new Error('inaccessible worktree')
        return { mode: 0o700, isDirectory: () => true }
      },
      readdirSync: () => [],
      observeResult: (_job, _id, _channel, _observation, call) => call(),
      launchWithRules: (_job, _id, _channel, call) => call({}),
      rulePrompt: (_delivery, prompt) => ({ prompt }), localRunContext: () => ({}), executionExpired: () => false,
      countCodeAttempt() {}, recordResult() {},
      setState(job, status, lifecycle) { Object.assign(job, { status, lifecycle }); return true },
    })
    f.context.byId('codex').code = async () => {
      launched = true
      if (failure === 'adapter throw') throw new Error('adapter failure')
      return { kind: 'down' }
    }
    await f.runCode(job)
    assert.equal(launched, failure !== 'before fingerprint')
    assert.equal(job.status, 'interrupted')
    assert.equal(job.lifecycle.state, 'REVIEW')
    assert.equal(job.lifecycle.reason, 'unknown-outcome')
    assert.equal(job.partialWrites, true)
    assert.equal(job.tried[0].partialWrites, true)
    assert.equal(job.route.handoffs, undefined)
  })
}

test('a read-only adapter throw records one safe failure and follows normal routing', async () => {
  for (const backup of [false, true]) {
    const f = fixture()
    const { job } = f.createCodeJob({ ...create, kind: 'fix', readOnly: true,
      only: backup ? ['codex', 'antigravity'] : ['codex'] })
    Object.assign(job, { agent: 'codex', status: 'running' })
    const recorded = []
    const counted = []
    Object.assign(f.context, {
      observeResult: (_job, _id, _channel, _observation, call) => call(),
      launchWithRules: (_job, _id, _channel, call) => call({}),
      rulePrompt: (_delivery, prompt) => ({ prompt }), localRunContext: () => ({}), executionExpired: () => false,
      countCodeAttempt: id => counted.push(id),
      recordResult: (_job, _id, _channel, result) => recorded.push(result),
      setState(job, status, lifecycle) { Object.assign(job, { status, lifecycle }); return true },
    })
    f.context.byId('codex').code = async () => { throw new Error('private adapter details') }
    await f.runCode(job)
    assert.deepEqual(counted, ['codex'])
    assert.equal(recorded.length, 1)
    const [result] = recorded
    assert.equal(result.ok, false)
    assert.equal(result.kind, 'failed')
    assert.ok(result.error)
    assert.doesNotMatch(result.error, /private adapter details/)
    assert.equal(job.tried[0].result, 'failed')
    assert.equal(job.tried[0].error, result.error)
    assert.equal(job.status, backup ? 'queued' : 'failed')
    assert.equal(job.items[0].status, job.status)
    if (backup) assert.equal(job.route.handoffs[0].to, 'antigravity')
    else assert.equal(job.items[0].error, result.error)
  }
})

test('queued text backup avoids status polling until the backup hold expires', async () => {
  const f = fixture()
  const gpt = { id: 'gpt', run() {} }
  const dot = { id: 'dot', run() {} }
  const until = '2026-12-10T12:03:00Z'
  const job = { agent: 'gpt', type: 'text', status: 'queued', lifecycle: { state: 'PAUSED' } }
  f.state.jobs.push(job)
  f.state.agents.gpt = { hold: { kind: 'limit' } }
  f.state.agents.dot = { hold: { kind: 'limit', until } }
  f.context.rules.status = () => ({})
  let polls = 0
  let handoffs = 0
  const pump = runInNewContext([
    section('function holdOf(', '/** The hold for what'),
    section('const textBackupHolds', '/** A text task'),
    section('let pumping = false', '/** A text task'),
    'pump',
  ].join('\n'), {
    ...f.context, AGENTS: [gpt, dot], codeJobFor: () => null, byId: id => id === 'dot' ? dot : gpt,
    watchdog() {}, rulesBlocked() {}, expireJob: () => false,
    setState: () => assert.fail('Unexpected queue transition'), dotBackupDenied: () => false, textBackup: () => 'dot',
    agentView: async () => { polls++; return { status: 'ready', underCap: true } },
    handOffText: () => { handoffs++; return true },
  })
  for (const tick of ['12:00', '12:01', '12:02']) {
    f.setTime(`2026-12-10T${tick}:00Z`)
    await pump()
    assert.equal(polls, 0)
    assert.equal(job.status, 'queued')
  }
  f.setTime(until)
  await pump()
  assert.equal(polls, 1)
  assert.equal(handoffs, 1)
})
