import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { createLifecycle, setState } from '../jobLifecycle.mjs'
import { expireJob, queueFields } from '../jobQueue.mjs'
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
  const holdOver = hold => Date.parse(hold.until) <= Date.parse(at)
  const rules = { canReadProject: (_job, id) => !denied.has(id) && !denied.has(`${_job.project}:${id}`) }
  const registrySource = readFileSync(new URL('../registry.mjs', import.meta.url), 'utf8')
  const projectLimits = runInNewContext(registrySource.replace(/^import .*\n/, '').replace(/^export /gm, '') + '\nprojectLimits')
  const context = {
    ...router, Date: Clock, state, AGENTS, byId, holdOver, rules, projectLimits, queueFields,
    LOCAL_MODELS: [{ id: 'qwen', lead: ['docs', 'analyze'] }, { id: 'manual', backup: ['review'] }], process: { env: {} },
    descriptorOf: a => ({
      id: a.id, label: a.id, connection: { type: 'cli' }, execution: { mode: a.id === 'manual' ? 'manual' : 'auto' },
      categories: a.id === 'qwen' ? ['docs', 'analyze'] : ['code', 'review', 'docs', 'analyze'],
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
    section('function publicJob(', 'const COORDINATOR_LIMIT'),
    '({ createCodeJob, codeJobFor, codeBackup, codeRouting, runCode, publicJob, kindOrder, planCodeRoute })',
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

test('scenario 9 [SIMULATED provider refusal, REAL routing] backup respects rights and tried agents and keeps intermediate output', async () => {
  const f = fixture()
  const { job } = f.createCodeJob(create)
  Object.assign(job, { status: 'running', agent: 'codex' })
  const res = { kind: 'limit', error: 'private provider diagnostic', text: 'partial output' }
  const transitions = []
  Object.assign(f.context, {
    observeResult: (_job, _id, _channel, _observation, call) => call(),
    launchWithRules: (_job, _id, _channel, call) => call({}),
    rulePrompt: () => ({}), localRunContext: () => ({}), executionExpired: () => false,
    countCodeAttempt() {}, recordResult() {}, holdFor: () => ({ kind: 'limit' }),
    setState(job, status, ctx) { transitions.push(ctx); job.status = status; return true },
  })
  f.context.byId('codex').code = async () => res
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
  assert.equal(transitions[0].intermediate, res.text)
  const route = json(f.publicJob(job).route)
  assert.deepEqual(route.handoffs, [{ from: 'codex', to: 'antigravity', reason: 'limit', at }])
  assert.ok(!JSON.stringify(route).includes(res.error))
})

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
  const post = runInNewContext('(async (req, client) => {' +
    section("    if (req.method === 'POST' && path === '/api/jobs')", '    m = /^\\/api\\/jobs\\/(j-\\d{8}-[0-9a-f]{6})\\/cancel') + '})', {
    ...router, Buffer, path: '/api/jobs', res: null, can: () => true, recheck: () => true, deny,
    send(...args) { replies.push(send(...args)) },
    state: { jobs: [] }, findRequestJob: () => null, hasRuleFields: () => false,
    byId: () => null, memoryRefsOf: refs => Array.isArray(refs) ? refs : [],
    jobForCaller: job => job,
    createJob: ({ queue }) => ({ job: created[created.push(queueFields(queue)) - 1] }),
    validateBridgeCodeBody: body => ({ ok: true, task: body.task, kind: 'review' }),
    buildReviewInbox: () => inbox, join, REVIEW_ROOT: 'review', TEAM_IN: 'in', rmSync() {},
    createCodeJob: (_body, _by, queue) => ({ job: created[created.push(queueFields(queue)) - 1] }),
  })
  async function request(body, client = 'bridge') {
    await post({ method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } }, client)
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
  assert.equal((await request({ type: 'code', project: 'jarvis', memoryRefs: ['knowledge#12'] })).data.project, 'jarvis')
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
  const memoryFor = runInNewContext(section('function memoryFor(', 'async function availableTextBackup(') + '\nmemoryFor', { rules })
  const job = { project: 'tech', memoryAudience: 'gpt', memoryPack: 'scoped memory' }
  assert.equal(memoryFor(job, 'gpt'), job.memoryPack)
  assert.equal(memoryFor(job, 'dot'), '')
  assert.equal(memoryFor({ ...job, project: 'helpers' }, 'gpt'), '')
})
