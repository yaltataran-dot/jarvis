import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { recoverLease, textBackup } from '../jobQueue.mjs'
import { createGraphRunner } from '../graphRunner.mjs'
import { CANDIDATE } from '../candidates.mjs'
import { buildVerifyTask, pickVerifier } from '../verify.mjs'

const result = 'Verified work records the outcome of each task before starting any downstream task.'
const pass = '{"verdict":"pass","reason":"Criteria met"}'
const verified = { id: 'a', goal: 'Check task outcomes', criteria: 'Outcomes are stated and consistent', verify: true, candidate: true }
const now = () => '2026-12-10T12:00:00.000Z'

function fixture(state = {}, jobs = new Map(), overrides = {}) {
  const calls = []
  const snapshots = []
  const cancels = []
  const runner = createGraphRunner({
    state, now, save: () => snapshots.push(structuredClone(state)), canReadProject: () => true,
    launchText() {
      const jobId = `producer-${jobs.size}`
      jobs.set(jobId, { final: false })
      return { jobId }
    },
    launchVerify(args) {
      calls.push(args)
      const jobId = `verifier-${jobs.size}`
      jobs.set(jobId, { final: false })
      return { jobId }
    },
    jobView: id => jobs.get(id),
    cancelJob(id) {
      cancels.push(id)
      jobs.set(id, { final: true, ok: false })
    },
    ...overrides,
  })
  let key = state.graphs.length
  function start(text = result, nodes = [verified]) {
    const { graph } = runner.create({ project: 'tech', nodes, requestKey: `test-${++key}` }, 'claude')
    runner.tick()
    jobs.set(runner.get(graph.id).nodes[0].jobId, { final: true, ok: true, result: text, executor: 'gpt' })
    runner.tick()
    return state.graphs.at(-1)
  }
  function answer(graph, text = pass) {
    jobs.set(graph.nodes[0].verifyJobId, { final: true, ok: true, result: text, executor: 'qwen' })
    runner.tick()
  }
  return { ...runner, start, answer, calls, state, jobs, snapshots, cancels }
}

test('[SIMULATED] pass unblocks dependents and persists the candidate with the settle', () => {
  const f = fixture()
  const graph = f.start(result, [verified, { id: 'b', goal: 'Follow up', deps: ['a'] }])
  const active = f.get(graph.id)
  assert.equal(active.nodes[0].state, 'running')
  assert.equal(active.nodes[0].phase, 'verifying')
  assert.equal(active.nodes[0].resultPreview, null)
  assert.equal(active.nodes[1].state, 'pending')
  assert.equal(f.calls[0].result, result)
  f.answer(graph)
  const [a, b] = f.get(graph.id).nodes
  assert.deepEqual(a.verdict, { verdict: 'pass', reason: 'Criteria met', verifier: 'qwen' })
  assert.equal(a.resultPreview, result)
  assert.equal(a.candidate.status, 'added')
  assert.equal(b.state, 'running')
  const settled = f.snapshots.find(s => s.graphs[0].nodes[0].state === 'done')
  assert.equal(settled.candidates[0].id, a.candidate.id)
})

for (const [label, answer, reason] of [
  ['fail', '{"verdict":"fail","reason":"Missing evidence"}', 'verify-failed'],
  ['unclear', 'perhaps', 'verify-unclear'],
]) {
  test(`[SIMULATED] ${label} blocks dependents and produces no candidate`, () => {
    const f = fixture()
    const graph = f.start(result, [verified, { id: 'b', goal: 'Follow up', deps: ['a'] }])
    f.answer(graph, answer)
    assert.equal(f.get(graph.id).nodes[0].reason, reason)
    assert.equal(f.get(graph.id).nodes[1].state, 'skipped')
    assert.deepEqual(f.state.candidates, [])
  })
}

test('[SIMULATED] no verifier available fails closed', () => {
  const f = fixture({}, new Map(), { launchVerify: () => ({ error: 'no helper' }) })
  const graph = f.start()
  assert.equal(graph.nodes[0].reason, 'verify-unavailable')
  assert.equal(graph.status, 'failed')
})

test('[SIMULATED] verifier failure is unknown and never relaunched', () => {
  const f = fixture()
  const graph = f.start()
  f.jobs.set(graph.nodes[0].verifyJobId, { final: true, ok: false })
  f.tick()
  f.tick()
  assert.equal(graph.nodes[0].reason, 'verify-unknown')
  assert.equal(f.calls.length, 1)
})

test('[SIMULATED] restart reconciles active, completed and missing verifier jobs without relaunch', () => {
  const f = fixture()
  const graph = f.start()
  const saved = f.snapshots.at(-1)
  const restart = () => fixture(structuredClone(saved), f.jobs)
  const active = restart()
  active.recoverOnStart()
  active.tick()
  assert.equal(active.get(graph.id).nodes[0].phase, 'verifying')
  assert.equal(active.calls.length, 0)
  active.answer(active.state.graphs[0])
  const complete = restart()
  complete.recoverOnStart()
  assert.equal(complete.get(graph.id).status, 'done')
  assert.equal(complete.calls.length, 0)
  f.jobs.delete(graph.nodes[0].verifyJobId)
  const missing = restart()
  missing.recoverOnStart()
  assert.equal(missing.get(graph.id).nodes[0].reason, 'verify-unknown')
  assert.equal(missing.calls.length, 0)
  const intent = fixture(structuredClone(f.snapshots.at(-2)), f.jobs)
  intent.recoverOnStart()
  assert.equal(intent.get(graph.id).nodes[0].reason, 'verify-unknown')
  assert.equal(intent.calls.length, 0)
})

test('[SIMULATED] cancel and watchdog stop the verifier and prevent candidates', () => {
  let at = now()
  const f = fixture({}, new Map(), { now: () => at, nodeMaxMs: 100 })
  const graph = f.start()
  assert.equal(f.cancel(graph.id).status, 'cancelled')
  assert.deepEqual(f.cancels, [graph.nodes[0].verifyJobId])
  const late = f.start()
  at = '2026-12-10T12:00:01.000Z'
  f.tick()
  assert.equal(late.nodes[0].reason, 'node-timeout')
  assert.equal(f.cancels.at(-1), late.nodes[0].verifyJobId)
  assert.deepEqual(f.state.candidates, [])
})

test('[SIMULATED] exact and near duplicates and secret-like drafts do not enter the outbox', () => {
  const f = fixture()
  for (const [text, status, reason] of [
    [result, 'added', undefined], [result.toUpperCase(), 'duplicate', 'exact'],
    [result + ' Always.', 'duplicate', 'near'], [result + ' password marker', 'skipped', 'secret-like'],
  ]) {
    const graph = f.start(text)
    f.answer(graph)
    assert.equal(graph.nodes[0].candidate.status, status)
    assert.equal(graph.nodes[0].candidate.reason, reason)
  }
  assert.equal(f.state.candidates.length, 1)
})

test('[SIMULATED] a verified addition keeps the outbox bounded and evicts handled items first', () => {
  const candidates = Array.from({ length: CANDIDATE.outbox }, (_, i) => ({
    id: `old-${i}`, text: `seed ${i}`, project: 'tech', status: i === 1 ? 'submitted' : 'new',
  }))
  const f = fixture({ candidates })
  f.answer(f.start())
  assert.equal(f.state.candidates.length, CANDIDATE.outbox)
  assert.equal(f.state.candidates[0].id, 'old-0')
  assert.ok(!f.state.candidates.some(item => item.id === 'old-1'))
  assert.equal(f.state.candidates.at(-1).text, result)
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

test('[SIMULATED HTTP] candidates require Claude and scope, project rights, newest first and idempotent handling', async () => {
  const state = { candidates: Array.from({ length: 60 }, (_, i) => ({
    id: 'c-' + i.toString(16).padStart(12, '0'), project: i === 58 ? 'helpers' : 'tech', status: 'new',
  })) }
  let saves = 0
  const rules = { canReadProject: ({ project }) => project === 'tech' }
  const { handleCandidateRequest, legacyScopes } = runInNewContext(
    section('async function handleCandidateRequest', 'const registry = loadClients') +
    section('const legacyScopes', 'const legacyEnabled') + ';({ handleCandidateRequest, legacyScopes })',
    { state, rules, send, Buffer, save: () => saves++ },
  )
  const call = (id, path = '/api/candidates', body, scope = true, recheck = true) => handleCandidateRequest({
    method: body === undefined ? 'GET' : 'POST',
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
  }, null, new URL(path, 'http://hub'), { id }, () => scope, () => recheck, deny)
  assert.ok(!legacyScopes.get('claude').includes('memory:propose')) // audit: the shared legacy token cannot prove it is claude
  assert.ok(!legacyScopes.get('bridge').includes('memory:propose'))
  for (const client of ['bridge', 'ui', 'dot-gateway', 'courier']) assert.equal((await call(client)).status, 403)
  assert.equal((await call('claude', undefined, undefined, false)).status, 403)
  const list = (await call('claude')).data.candidates
  assert.equal(list.length, 50)
  assert.equal(list[0].id, state.candidates[59].id)
  assert.ok(list.every(item => item.project === 'tech'))
  assert.equal((await call('claude', '/api/candidates?project=helpers')).data.candidates.length, 0)
  const handle = i => `/api/candidates/${state.candidates[i].id}/handled`
  assert.equal((await call('claude', handle(58), { status: 'submitted' })).status, 404)
  assert.equal((await call('claude', handle(59), { status: 'submitted' }, true, false)).status, 403)
  assert.equal((await call('claude', handle(59), { status: 'submitted' })).data.status, 'submitted')
  assert.equal((await call('claude', handle(59), { status: 'rejected' })).data.status, 'submitted')
  assert.equal(saves, 1)
})

test('[SIMULATED HTTP] verifier jobs are owner-only and cannot create plans or graphs', async () => {
  const job = { by: 'claude', project: 'tech', graphVerify: { graphId: 'g-1', nodeId: 'a' } }
  const rules = { canReadProject: () => true }
  const visible = runInNewContext(section('function canReadJobProject', 'const registry = loadClients') +
    'canReadJobProject', { rules })
  assert.equal(visible(job, 'claude'), true)
  for (const id of ['bridge', 'dot', 'ui']) assert.equal(visible(job, id), false)
  rules.canReadProject = () => false
  assert.equal(visible(job, 'claude'), false)
  const dispatch = runInNewContext('(async (path, caller) => {' +
    section("    if (path === '/api/plans' ||", "    if (req.method === 'POST' && path === '/api/jobs')") + '})', { deny })
  assert.equal((await dispatch('/api/plans', { id: 'claude', job })).status, 403)
  assert.equal((await dispatch('/api/graphs', { id: 'claude', job })).status, 403)
})

test('[SIMULATED adapters] verifier admission excludes the actual producer and protects the owner reserve', () => {
  const jobs = [{ id: 'producer', agent: 'gpt', doneBy: 'qwen' }]
  const agent = { id: 'gpt', run() {}, capabilities: ['text'] }
  const graph = { id: 'g-1', owner: 'claude', project: 'tech' }
  const node = { id: 'a', executor: 'auto', jobId: 'producer', goal: 'Review', criteria: 'Complete' }
  let created
  const facts = { ready: true, canRead: true, remaining: 9 }
  const launch = runInNewContext(section('function pendingHelperJobs', 'function launchPlanProposal') + 'launchGraphVerify', {
    state: { jobs }, rules: { canReadProject: () => true, check() {} },
    graphJobView: id => ({ executor: jobs.find(job => job.id === id).doneBy }),
    planContext: () => ({ executors: { gpt: facts, qwen: facts, dot: facts }, reserve: 8 }),
    byId: id => id === 'dot' ? { ...agent, callbackJobs: true } : agent,
    buildVerifyTask, pickVerifier,
    createTextJob: (helper, options) => { created = { helper, options }; return { job: { id: 'verify' } } },
  })
  jobs.push({ agent: 'gpt', status: 'queued' })
  assert.equal(launch({ graph, node, result }).error, 'verify-unavailable')
  jobs.pop()
  assert.equal(launch({ graph, node, result }).jobId, 'verify')
  assert.equal(created.helper.id, 'gpt')
  assert.equal(created.options.by, 'claude')
  assert.equal(created.options.memoryPack, undefined)
  assert.match(created.options.task, /Verified work/)
})

test('[SIMULATED adapters] verifier job is persisted with its link, is read-only and has no tools or backup', () => {
  const node = { id: 'a', phase: 'verifying' }
  const graph = { id: 'g-1', nodes: [node] }
  const state = { jobs: [], graphs: [graph] }
  const snapshots = []
  const { createTextJob, localRunContext } = runInNewContext(
    section('function createTextJob(', 'function createJob(') +
    section('function localRunContext(', 'function memoryFor(') + ';({ createTextJob, localRunContext })', {
      state, now, save: () => snapshots.push(structuredClone(state)), holdOf: () => null,
      today: () => '2026-12-10', DAILY_TEXT: 30, memoryRefsOf: () => [], memoryPackOf: () => '',
      queueFields: () => ({}), initializeJob: () => true, randomBytes: () => Buffer.alloc(3),
      setImmediate() {}, pump() {},
    },
  )
  const options = { task: 'Check the result', by: 'claude', verification: { graph, node } }
  const { job } = createTextJob({ id: 'gpt' }, options)
  assert.equal(snapshots[0].graphs[0].nodes[0].verifyJobId, job.id)
  assert.deepEqual(snapshots[0].jobs[0].graphVerify, { graphId: 'g-1', nodeId: 'a' })
  assert.equal(job.readOnly, true)
  assert.equal(localRunContext(job, {}).toolsDisabled, true)
  assert.equal(textBackup(job), null)
  assert.equal(createTextJob({ id: 'gpt' }, options).code, 409)
  assert.equal(state.jobs.length, 1)
})

test('[SIMULATED] restart and lease expiry cannot requeue an interrupted verifier execution', () => {
  for (const restart of [true, false]) {
    const job = {
      graphVerify: { graphId: 'g-1', nodeId: 'a' }, status: 'running',
      lifecycle: { state: 'RUNNING', attempt: 1 }, items: [{ status: 'running' }],
    }
    const transitions = []
    assert.equal(recoverLease(job, now(), (target, status, context) => {
      transitions.push(context.state)
      target.status = status
      return true
    }, restart), true)
    assert.deepEqual(transitions, [restart ? 'FAILED' : 'TIMEOUT'])
    assert.equal(job.items[0].status, 'failed')
  }
})

test('[SIMULATED] a failed settlement save rolls back the candidate and a retry adds it once', () => {
  let fail = false
  const f = fixture({}, new Map(), { save() { if (fail) throw new Error('disk') } })
  const graph = f.start()
  fail = true
  assert.throws(() => f.answer(graph), /disk/)
  assert.equal(f.get(graph.id).nodes[0].phase, 'verifying')
  assert.deepEqual(f.state.candidates, [])
  fail = false
  f.tick()
  f.tick()
  assert.equal(f.get(graph.id).status, 'done')
  assert.equal(f.state.candidates.length, 1)
  assert.equal(f.calls.length, 1)
})
