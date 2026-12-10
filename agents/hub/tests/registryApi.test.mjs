import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { createContext, runInContext, runInNewContext } from 'node:vm'
import { codeTimezone, DAILY_UNIT, DAY_TIMEZONE, projectHelper } from '../registry.mjs'
import { backupFor } from '../router.mjs'
import { classifyAttempt, createRegistryStats } from '../registryStats.mjs'

const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
function section(start, end) {
  const offset = source.indexOf(start)
  const stop = source.indexOf(end, offset)
  assert.ok(offset >= 0 && stop > offset)
  return source.slice(offset, stop)
}

test('registry routes use the agents read scope and return 404 for an unknown helper', async () => {
  const handler = runInNewContext('(async (req, path) => {' +
    section('    const registryRoute =', "    if (req.method === 'GET' && path === '/api/auth/failures')") + '})', {
    can: scope => scope === 'view' && allowed,
    send: (_res, status, data) => ({ status, data }),
    res: null,
    deny: () => ({ status: 403 }),
    AGENTS: [{ id: 'gpt' }],
    byId: id => id === 'gpt' ? { id } : null,
    registryView: agent => ({ descriptor: { id: agent.id } }),
  })
  let allowed = false
  const get = path => handler({ method: 'GET' }, path)
  assert.equal((await get('/api/registry')).status, 403)
  assert.equal((await get('/api/registry/gpt')).status, 403)
  allowed = true
  assert.equal((await get('/api/registry')).data.helpers[0].descriptor.id, 'gpt')
  assert.equal((await get('/api/registry/gpt')).data.descriptor.id, 'gpt')
  assert.equal((await get('/api/registry/unknown')).status, 404)
  assert.match(source, /path === '\/api\/agents'\)\s+return can\('view'\)/)
  assert.doesNotMatch(section('async function registryView', '/**\n * The Instagram banner'), /\bholdOf\(/)
  assert.equal([...source.matchAll(/\.recordAttemptOutcome\(/g)].length, 1)
  for (const channel of ['images', 'text', 'code', 'inbox', 'workflow-tool'])
    assert.match(source, new RegExp("recordResult\\([^\\n]*'" + channel + "'"))
})

function scenario(t, id = 'gpt') {
  const data = mkdtempSync(join(process.cwd(), '.registry-scenario-'))
  t.after(() => rmSync(data, { force: true, recursive: true }))
  const descriptor = {
    id, label: id, connection: { type: 'cli' }, categories: ['text'], execution: { mode: 'auto' },
    tools: [], security: [], limits: { unit: 'text-tasks', perDay: 30, timezone: DAY_TIMEZONE }, slot: id,
  }
  const stats = createRegistryStats(data)
  const job = { id: 'fixture', agent: id, status: 'running', kind: 'research', items: [{}] }
  const context = {
    outcomeStats: stats, classifyAttempt, attemptOf: () => 1, CODE_KINDS: { research: [] }, shuttingDown: false,
    log() { assert.fail('Unexpected outcome recording error') },
  }
  const recordResult = runInNewContext(section('function recordResult(', 'async function observeResult(') + 'recordResult', context)
  const view = (reported = { loggedIn: true }, storedHold = null, counters = []) => projectHelper({
    descriptor, reported, storedHold, counters, load: { activeJobs: 0, leases: 0, slotBusy: false },
    stats: stats.helperStats(id),
  })
  return { data, job, recordResult, view, stats }
}

test('[REAL] 6 GPT hub cap on isolated state records refusal and still takes the existing fallback branch', async t => {
  const { canRetryTextFailure } = await import('../jobQueue.mjs')
  const { job, recordResult, view } = scenario(t)
  const key = '2026-12-09'
  const state = { dailyText: { [key]: 29 } }
  const counters = () => [{ unit: 'text-tasks', perDay: 30, used: state.dailyText[key], timezone: DAY_TIMEZONE }]
  assert.equal(view(undefined, null, counters()).status, 'ready')
  state.dailyText[key]++
  let fallback = false
  const runText = runInNewContext(section('async function runText(job)', '  const launch = delivery =>') + '\n}\nrunText', {
    byId: id => ({ id }), running: new Map([['gpt', {}]]), state, today: () => key,
    DAILY_TEXT: 30, recordResult, async reassignText(_job, kind) { fallback = canRetryTextFailure(kind); return fallback },
  })
  await runText(job)
  const row = view(undefined, null, counters())
  assert.equal(row.status, 'limited')
  assert.equal(row.limits.daily[0].remaining, 0)
  assert.equal(row.stats.categories.text.limit.count, 1)
  assert.deepEqual(row.recentErrors, ['local-cap'])
  assert.ok(fallback)
})

const cases = [
  ['6 provider refusal', 'limit', 'limited', 'limit'],
  ['7 authorization error', 'unauthorized', 'unauthorized', 'auth'],
  ['8 external executor unavailable', 'down', 'down', 'unavailable'],
]
for (const [label, kind, status, outcome] of cases) {
  test('[SIMULATED] ' + label + ' updates registry and preserves fallback eligibility', async t => {
    const { canRetryTextFailure } = await import('../jobQueue.mjs')
    const { job, recordResult, view } = scenario(t)
    const result = { ok: false, kind, error: 'private upstream diagnostic' }
    assert.equal(view().status, 'ready')
    const eligible = canRetryTextFailure(kind)
    assert.ok(eligible)
    recordResult(job, 'gpt', 'text', result)
    recordResult(job, 'gpt', 'text', result)
    const row = view(undefined, { kind, reason: result.error })
    assert.equal(row.status, status)
    assert.equal(row.stats.categories.text[outcome].count, 1)
    assert.deepEqual(row.recentErrors, [kind])
    assert.equal(canRetryTextFailure(kind), eligible)
    assert.ok(!JSON.stringify(row).includes(result.error))
  })
}

test('[REAL] 8 local adapter with unavailable endpoint records failure and preserves code fallback eligibility', async t => {
  const { data, job, recordResult, view } = scenario(t, 'qwen')
  const rules = new URL('../hubRules.mjs', import.meta.url)
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '../hubRules.mjs' && context.parentURL?.endsWith('/agents/ollama.mjs') && !existsSync(rules))
        return { url: 'data:text/javascript,export const neutralizeRuleMarkers = text => text', shortCircuit: true }
      return next(specifier, context)
    },
  })
  t.after(() => hook.deregister())
  const { ollamaAgent } = await import('../agents/ollama.mjs')
  const agent = ollamaAgent({ id: 'qwen', model: 'qwen', url: 'http://127.0.0.1:65534' })
  const backup = { id: 'codex' }
  job.order = [agent.id, backup.id]
  job.tried = [{ agent: agent.id }]
  const nextHelper = () => runInNewContext(section('function codeBackup', '/**\n * The development task') + 'codeBackup', {
    byId: id => id === backup.id ? backup : agent,
    rules: { canReadProject: () => true }, codeCanTake: () => true, backupFor,
    codeRouting: (kind, baseOrder, priority) => ({
      kind, baseOrder, priority, views: [agent, backup].map(({ id }) => ({
        descriptor: { id, execution: { mode: 'auto' }, categories: ['research'] }, status: 'ready',
      })),
    }),
  })(job, agent.id)
  assert.equal(nextHelper(), backup)
  assert.equal(view().status, 'ready')
  const reported = await agent.status()
  assert.equal(reported.available, false)
  const result = await agent.code({ prompt: 'Local test', work: data, readOnly: true, timeoutMs: 1000 })
  // A restricted sandbox may reject the socket before it can return ECONNREFUSED.
  const sandboxDenied = result.kind === 'failed' && /\b(?:EPERM|EACCES)\b/.test(result.error)
  if (sandboxDenied) t.diagnostic('Loopback socket denied by sandbox; tested the real adapter failure and down status')
  else assert.equal(result.kind, 'down')
  recordResult(job, 'qwen', 'code', result)
  const row = view(reported)
  assert.equal(row.status, 'down')
  assert.equal(row.stats.categories.research[sandboxDenied ? 'failure' : 'unavailable'].count, 1)
  assert.deepEqual(row.recentErrors, [sandboxDenied ? 'failed' : 'down'])
  assert.equal(nextHelper(), backup)
})

test('outcome storage errors are logged without propagating into the job', () => {
  const logged = []
  const recordResult = runInNewContext(section('function recordResult(', 'async function observeResult(') + 'recordResult', {
    shuttingDown: false,
    outcomeStats: { recordAttemptOutcome() { throw new Error('private storage diagnostic') } },
    classifyAttempt, attemptOf: () => 1,
    log: message => logged.push(message),
  })
  assert.doesNotThrow(() => recordResult({ id: 'fixture' }, 'gpt', 'text', { ok: true }))
  assert.deepEqual(logged, ['registry outcome could not be saved'])
})

test('a workflow step records early refusal and cancels in beforeCall, with stable attempt IDs', async t => {
  const { job, recordResult, view, stats } = scenario(t)
  job.workflow = { next: 0 }
  let mode = 'on'
  let reason
  const agent = {
    invokeRulesError: 'fixture refusal',
    async invokeTool({ beforeCall }) { return { ok: beforeCall() } },
  }
  class RulesBlocked extends Error {}
  const toolRunning = new Set()
  const invoke = runInNewContext('({' +
    section('  async invoke(agentId, payload, job)', '  cancelChild(id)') + '}).invoke', {
    byId: () => agent, toolRunning, running: new Map(), shuttingDown: false,
    setImmediate() {}, pump() {}, attemptOf: () => 1, recordResult, RulesBlocked,
    rulesBlocked() {}, rules: { status: () => ({ mode, reason }), check() {} },
    launchWithRules: (_job, _agent, _phase, call) => call({}),
  })
  const payload = { beforeCall: () => false }
  assert.equal((await invoke('gpt', payload, job)).refused, true)
  assert.equal((await invoke('gpt', payload, job)).refused, true)
  assert.equal(view().stats.categories['workflow-tool'].failure.count, 1)
  mode = 'off'
  job.workflow.next = 1
  await invoke('gpt', payload, job)
  await invoke('gpt', payload, job)
  await invoke('gpt', { ...payload, attempt: 2 }, job)
  assert.equal(view().stats.categories['workflow-tool'].cancelled.count, 2)
  reason = 'blocked'
  job.workflow.next = 2
  await invoke('gpt', payload, job)
  assert.deepEqual(view().recentErrors, ['refused', 'cancelled', 'cancelled'])
  reason = undefined
  toolRunning.add('gpt')
  assert.equal((await invoke('gpt', payload, job)).unavailable, true)
  assert.equal(view().stats.categories['workflow-tool'].unavailable.count, 1)
  toolRunning.delete('gpt')
  const accepted = { beforeCall: () => true }
  assert.equal((await invoke('gpt', accepted, job)).ok, true)
  assert.equal((await invoke('gpt', accepted, job)).ok, true)
  assert.equal((await invoke('dot', accepted, job)).ok, true)
  assert.equal(view().stats.categories['workflow-tool'].success.count, 1)
  assert.equal(stats.helperStats('dot').categories['workflow-tool'].success.count, 1)
})

test('inbox expiry and owner cancel record one outcome per claim attempt', async t => {
  const { job, recordResult, view } = scenario(t, 'chatgpt')
  const now = () => '2026-12-09T12:00:00.000Z'
  const claim = attempt => Object.assign(job, {
    status: 'running', lifecycle: { state: 'CLAIMED', attempt }, inboxClaim: 'token',
    lease: { expiresAt: attempt === 1 ? now() : '2026-12-09T13:00:00.000Z' },
  })
  const setState = (job, status) => {
    Object.assign(job, { status, lifecycle: { ...job.lifecycle, state: status.toUpperCase() } })
    delete job.lease
    return true
  }
  const context = {
    now, recordResult, setState, attemptOf: job => job.lifecycle.attempt, job, m: [null, job.id],
    rules: { status: () => ({}) }, endRules() {}, save() {}, stopCancelledJob() {},
    refreshInboxJob: (job, at) => Date.parse(job.lease?.expiresAt) <= Date.parse(at) && setState(job, 'queued'),
    mutating: true, client: 'ui', res: null, can: () => true, checkEmptyAction: () => true,
    findVisibleJob: () => job, send: (_res, status) => status, jobForCaller: job => job,
  }
  const sandbox = createContext(context)
  const refresh = runInContext(section('function claimedInbox(', 'const server = createServer') + 'refreshChatGPT', sandbox)
  // the owner-cancel handler calls the shared helper, which lives earlier in the file
  context.cancelQueuedJob = runInContext(section('function cancelQueuedJob(', 'try {\n  lifecycle.reconcile') + 'cancelQueuedJob', sandbox)
  claim(1)
  assert.equal(refresh(job, now()), true)
  assert.equal(refresh(job, now()), false)
  assert.equal(view().stats.categories.text.timeout.count, 1)
  claim(2)
  const cancel = runInContext('(async () => {' + section("    if (m && mutating) {\n      if (!can('jobs:cancel'))",
    '    m = /^\\/api\\/agents') + '})', sandbox)
  assert.equal(await cancel(), 200)
  assert.equal(await cancel(), 409)
  recordResult(job, 'chatgpt', 'inbox', { ok: true }, { attempt: 2 })
  assert.equal(view().stats.categories.text.cancelled.count, 1)
  assert.equal(view().stats.categories.text.success, undefined)
})

for (const kind of ['timeout', 'cancelled', 'postprocess']) {
  test('launched image records ' + kind + ' during postprocessing', async t => {
    const { data, job, recordResult, view } = scenario(t, 'codex')
    job.items = [{ status: 'queued', n: 1 }]
    const slot = { jobId: job.id }
    const context = {
      byId: () => ({ id: 'codex', run: async () => ({ ok: true }) }), DATA: data, join,
      mkdirSync() {}, save() {}, running: new Map([['codex', slot]]), attemptOf: () => 1,
      executionExpired: () => slot.expired, state: { daily: {} },
      today: () => 'day', DAILY_IMAGES: 10, jobRef: () => null, imagePrompt: () => '',
      launchWithRules: (_job, _agent, _phase, call) => call({}), rulePrompt: () => ({}), localRunContext() {},
      recordResult, RulesBlocked: class extends Error {}, shuttingDown: false,
      async convertToJpeg() {
        if (kind === 'postprocess') throw new Error('converter failed')
        if (kind === 'timeout') slot.expired = true
        else context.shuttingDown = true
      },
    }
    const runImages = runInNewContext(section('async function runImages(', 'function localRunContext(') + 'runImages', context)
    if (kind === 'postprocess') await assert.rejects(runImages(job), /converter failed/)
    else await runImages(job)
    const outcome = kind === 'postprocess' ? 'failure' : kind
    assert.equal(view().stats.categories.images[outcome].count, 1)
    assert.deepEqual(view().recentErrors, [kind])
  })
}

test('shutdown arms forced exit before the snapshot flush and bounds its wait', async () => {
  const calls = []
  const timers = new Map()
  let close
  const { stop, recordResult } = runInNewContext(
    section('function recordResult(', 'async function observeResult(') +
    section('const stop = () => {', "process.on('SIGTERM'") + '({ stop, recordResult })', {
    shuttingDown: false, state: { jobs: [] }, running: new Map([['codex', {
      finishImage: result => recordResult({ id: 'image-job' }, 'codex', 'images', result, { attempt: 1 }),
    }]]),
    classifyAttempt,
    setTimeout(callback, delay) { calls.push(delay); timers.set(delay, callback) },
    outcomeStats: {
      recordAttemptOutcome(event, { sync }) { calls.push([event.outcome, sync]) },
      flush() { calls.push('flush'); return new Promise(() => {}) },
    },
    server: { close(callback) { close = callback } },
    process: { exit() { calls.push('exit') } },
  })
  stop()
  const closed = close()
  assert.deepEqual(calls, [3000, ['cancelled', false], 250, 'flush'])
  timers.get(250)()
  await closed
  assert.equal(calls.at(-1), 'exit')
})

test('Codex migrates the larger Moscow count and rolls over at UTC midnight', async () => {
  const state = { dailyCode: { '2026-12-09': { codex: 39 }, '2026-12-10': { codex: 2, qwen: 7 } }, daily: {} }
  const { migrateCodexCode, countCodeAttempt, codeToday } = runInNewContext(
    section('function migrateCodexCode(', 'const codeAgents') + '({ migrateCodexCode, countCodeAttempt, codeToday })',
    { state, DAY_TIMEZONE })
  const before = new Date('2026-12-09T20:59:59Z')
  const boundary = new Date('2026-12-09T21:00:00Z')
  const midnight = new Date('2026-12-10T00:00:00Z')
  assert.equal(migrateCodexCode(state, boundary), true)
  assert.equal(codeToday('codex', before), 39)
  assert.equal(codeToday('codex', boundary), 39)
  assert.equal(codeToday('qwen', boundary), 7)
  countCodeAttempt('codex', boundary)
  assert.equal(codeToday('codex', new Date('2026-12-09T23:59:59Z')), 40)
  assert.equal(codeToday('codex', midnight), 0)
  assert.equal(migrateCodexCode(state, midnight), false)
  countCodeAttempt('qwen', boundary)
  assert.equal(codeToday('qwen', midnight), 8)
  const descriptor = { id: 'codex', label: 'codex', connection: { type: 'cli' }, categories: ['code', 'images'],
    execution: { mode: 'auto' }, tools: [], security: [], slot: 'codex',
    limits: { unit: DAILY_UNIT.code, perDay: 40, timezone: codeTimezone('codex') } }
  const registryView = runInNewContext(section('function registryCounters', '/**\n * The Instagram banner') + 'registryView', {
    descriptorOf: () => descriptor, state: { ...state, jobs: [], agents: {} }, running: new Map(), toolRunning: new Set(),
    codeToday: id => codeToday(id, boundary), DAILY_CODE: { codex: 40 }, DAILY_IMAGES: 20,
    codeTimezone, DAILY_UNIT, DAY_TIMEZONE, today: () => '2026-12-10', holdOver: () => false, projectHelper,
    outcomeStats: undefined,
  })
  const row = await registryView({ id: 'codex', status: () => ({ loggedIn: true }) })
  assert.equal(row.limits.daily[0].timezone, 'UTC')
  assert.equal(row.limits.daily[0].remaining, 0)
  assert.equal(row.limits.daily[1].timezone, DAY_TIMEZONE)
  const agentView = runInNewContext(section('async function agentView', 'async function registryView') + 'agentView', {
    descriptorOf: () => ({ label: 'local-model qwen' }),
    holdOf: () => null, statusOf: () => 'ready', verdictOf: () => ({}), running: new Map(), toolRunning: new Set(),
    state: { ...state, jobs: [] }, today: () => '2026-12-10', DAILY_CODE: { codex: 40, qwen: 300 }, DAILY_IMAGES: 20,
    codeToday: id => codeToday(id, boundary), codeTimezone,
  })
  const legacy = await agentView({ id: 'codex', status: async () => ({}) })
  assert.equal(legacy.codeTimezone, 'UTC')
  assert.equal(legacy.codeToday, 40)
  const privateName = ['sk', '-fixture'].join('')
  const local = await agentView({ id: 'qwen', local: true, title: privateName, status: async () => ({ model: privateName }) })
  assert.equal(local.title, 'local-model qwen')
  assert.equal(local.detail.model, 'local-model qwen')
  assert.equal(local.codeTimezone, undefined)
})

test('Codex migration after 21:00 UTC rebuilds the count from job records when the old key was replaced', () => {
  const state = { dailyCode: { '2026-12-10': { qwen: 1 } }, daily: {}, jobs: [
    { type: 'code', tried: [{ agent: 'codex', at: '2026-12-09T08:00:00Z', result: 'done' }, { agent: 'codex', at: '2026-12-09T09:00:00Z', result: 'failed' },
      { agent: 'codex', at: '2026-12-09T10:00:00Z', result: 'cancelled' }, { agent: 'qwen', at: '2026-12-09T10:00:00Z', result: 'done' }] },
    { type: 'text', tried: [{ agent: 'codex', at: '2026-12-09T11:00:00Z', result: 'done' }] },
    { type: 'code', tried: [{ agent: 'codex', at: '2026-12-08T11:00:00Z', result: 'done' }] }] }
  const { migrateCodexCode, codeToday } = runInNewContext(
    section('function migrateCodexCode(', 'const codeAgents') + '({ migrateCodexCode, codeToday })', { state, DAY_TIMEZONE })
  const at = new Date('2026-12-09T21:15:00Z')
  assert.equal(migrateCodexCode(state, at), true)
  assert.equal(codeToday('codex', at), 2)
})
