import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { failureRate, rankHelpers, scoreHelper, STATS_MAX_AGE_MS } from '../scoring.mjs'
import { backupFor, preferredCriticalHelper, routeTask } from '../router.mjs'

const kind = 'docs'
const now = Date.parse('2026-12-11T00:00:00Z')
const sample = (success, failure, speed) => ({
  success: { count: success, timedCount: speed === undefined ? 0 : success, totalDurationMs: (speed ?? 0) * success },
  failure: { count: failure, timedCount: failure, totalDurationMs: 9000 },
})
const view = (id, { stats, cost = 'quota', capabilities, status = 'ready' } = {}) => ({
  descriptor: { id, cost, capabilities, execution: { mode: 'auto' }, categories: [kind], security: [] },
  status,
  stats: stats && { lastSuccess: new Date(now).toISOString(), categories: { [kind]: stats } },
})

test('hostile stats are sanitised in both category and pooled scores', () => {
  const recent = new Date(now).toISOString()
  const stale = new Date(now - STATS_MAX_AGE_MS - 1).toISOString()
  const skew = new Date(now + 5 * 60 * 1000).toISOString()
  const future = new Date(now + 5 * 60 * 1000 + 1).toISOString()
  const outcomes = Object.assign(Object.create({ timeout: { count: 100 } }), {
    ['__proto__']: { count: 100 },
    constructor: { count: 100 },
    unknown: { count: 100 },
    cancelled: { count: 100 },
    failure: { count: 2 },
    success: sample(3, 0, 120).success,
    lastSuccess: recent,
  })
  Object.defineProperty(outcomes, 'limit', { value: { count: 100 } })
  const cases = [
    ['own enumerable known outcomes', outcomes, recent, 0.6, 120],
    ['known failures', { ...sample(3, 0, 120), limit: { count: 1 },
      auth: { count: 1 }, timeout: { count: 1 } }, skew, 0.5, 120],
    ['invalid counts', { ...sample(5, -2, 120), timeout: { count: 1.5 },
      auth: { count: Number.MAX_SAFE_INTEGER + 1 }, limit: { count: '9' } }, recent, 1, 120],
    ['negative duration', sample(5, 0, -1), recent, 1, null],
    ['non-finite duration', sample(5, 0, Infinity), recent, 1, null],
    ['negative timed count', { success: { count: 5, timedCount: -1, totalDurationMs: 120 } }, recent, 1, null],
    ['fresh category with stale helper', outcomes, stale, 0.6, 120],
    ['stale category with fresh helper', { ...outcomes, lastSuccess: stale }, recent, null, null],
    ['future category with fresh helper', { ...outcomes, lastSuccess: future }, recent, null, null],
    ['valid activity beside a future timestamp', { ...outcomes, lastFailure: future }, stale, 0.6, 120],
    ['future helper', steady, future, null, null],
    ['invalid helper timestamp', steady, 'invalid', null, null],
    ['missing helper timestamp keeps the 5.4 behavior (no activity data, figures count)', steady, undefined, 0.4, 301],
    ['null category', null, recent, null, null],
    ['odd category', ['success'], recent, null, null],
  ]
  for (const [label, category, lastSuccess, quality, speedMs] of cases) {
    const helper = view('a')
    helper.stats = { lastSuccess, categories: { [kind]: category, empty: null,
      stale: { ...sample(0, 100, 1), lastFailure: stale } } }
    for (const scope of [kind, undefined]) {
      const score = scoreHelper(helper, { kind: scope, now })
      assert.equal(score.quality, quality, label)
      assert.equal(score.speedMs, speedMs, label)
    }
    const expectedFailureRate = quality === null ? null : 1 - quality
    assert.equal(failureRate(helper, kind, 5, now), expectedFailureRate, label)
  }
})

test('score uses completed outcomes and timed successes for the requested kind', () => {
  const helper = view('a', { capabilities: ['web-search'], stats: { ...sample(3, 2, 120), cancelled: { count: 40 } } })
  helper.stats.categories.code = sample(10, 0, 1000)
  assert.deepEqual(scoreHelper(helper, { kind, now }), { quality: 0.6, speedMs: 120, cost: 'quota', needsTools: true })
  assert.equal(scoreHelper(helper, { kind, now, minSample: 6 }).quality, null)
  assert.equal(scoreHelper(helper, { now }).speedMs, (360 + 10000) / 13)
  helper.stats.lastSuccess = new Date(now - STATS_MAX_AGE_MS - 1).toISOString()
  assert.deepEqual(scoreHelper(helper, { kind, now }), { quality: null, speedMs: null, cost: 'quota', needsTools: true })
})

test('cost classes come from the descriptor, with free local models and quota defaults', () => {
  for (const id of ['gpt', 'codex', 'dot']) assert.equal(scoreHelper({ descriptor: { id } }).cost, 'quota')
  assert.equal(scoreHelper({ descriptor: { id: 'qwen' } }).cost, 'free')
  assert.equal(scoreHelper({ descriptor: { connection: { type: 'local-http' } } }).cost, 'free')
  assert.equal(scoreHelper(view('metered', { cost: 'paid' })).cost, 'paid')
})

const steady = sample(4, 6, 301)
const better = sample(7, 3, 1000)
const fast = sample(4, 6, 100)
const cases = [
  ['quality at the margin', { stats: steady }, { stats: better }, {}, 'quality'],
  ['better quality at a higher cost', { stats: steady }, { stats: better, cost: 'paid' }, {}, null],
  ['strictly more than three times faster', { stats: steady }, { stats: fast }, {}, 'speed'],
  ['exactly three times faster', { stats: sample(4, 6, 300) }, { stats: fast }, {}, null],
  ['faster at a higher cost', { stats: steady }, { stats: fast, cost: 'paid' }, {}, null],
  ['background prefers cheaper', {}, { cost: 'free' }, { priority: 0 }, 'cost'],
  ['normal priority keeps equal scores in order', { stats: fast }, { stats: fast, cost: 'free' }, {}, null],
  ['unknown data', {}, { stats: better }, {}, null],
  ['fast but undersampled', { stats: steady }, { stats: sample(2, 0, 10) }, {}, null],
  ['critical keeps higher quality', { stats: steady }, { stats: sample(3, 7, 100) }, { critical: true }, null],
  ['critical permits equal-quality speed promotion', { stats: steady }, { stats: fast }, { critical: true }, 'speed'],
  ['critical keeps quota ahead of local', { stats: steady }, { stats: better, cost: 'free' }, { critical: true }, null],
  ['explicit order disables cost preference too', {}, { cost: 'free' }, { minSample: Infinity, priority: 0 }, null],
]

for (const [label, first, next, options, reason] of cases) {
  test(label, () => {
    const views = [view('a', first), view('b', next), view('c', { stats: sample(10, 0, 1) })]
    const before = structuredClone(views)
    const ranked = rankHelpers(views, { kind, now, ...options })
    assert.deepEqual(ranked, {
      order: reason ? ['b', 'a', 'c'] : ['a', 'b', 'c'],
      reasons: reason ? [{ id: 'b', reason }] : [],
    })
    assert.deepEqual(rankHelpers(views, { kind, now, ...options }), ranked)
    assert.deepEqual(views, before)
  })
}

test('required tools filter candidates before scoring and are reported', () => {
  const views = [
    view('a', { stats: better, capabilities: ['web-search'] }),
    view('b', { capabilities: ['web-search', 'connectors'] }),
    view('c'),
  ]
  const routed = routeTask({ kind, now, baseOrder: ['a', 'b', 'c'], views, needTools: ['web-search', 'connectors'] })
  assert.deepEqual(routed.order, ['b'])
  assert.deepEqual(routed.reasons, [{ id: 'a', reason: 'tools' }, { id: 'c', reason: 'tools' }])
  assert.deepEqual(routed.skipped, routed.reasons)
  assert.equal(routeTask({ kind, baseOrder: ['c'], views: [{ ...views[2], descriptor: {
    ...views[2].descriptor, tools: ['web-search'],
  } }], needTools: 'web-search' }).chosen, 'c')
})

test('critical failover rejects local fallback by default and rechecks rights with owner opt-in', () => {
  const input = {
    failed: 'a', kind, now, critical: true, baseOrder: ['a', 'b', 'qwen'],
    views: [view('a'), view('b'), view('qwen', { cost: 'free' })],
    canReadProject: id => id !== 'b',
  }
  assert.equal(backupFor(input).chosen, null)
  const routed = backupFor({ ...input, allowLocalFallback: true })
  assert.equal(routed.chosen, 'qwen')
  assert.deepEqual(routed.skipped, [{ id: 'a', reason: 'excluded' }, { id: 'b', reason: 'no-rights' }])
})

test('critical backup rejects lower quality and priority zero respects reserve', () => {
  const views = [view('a', { stats: better }), view('b', { stats: steady }), view('c', { stats: better }), view('d', { stats: better })]
  views[2].limits = { daily: [{ unit: 'code-attempts', remaining: 8 }] }
  const input = { kind, now, failed: 'a', baseOrder: ['a', 'b', 'c', 'd'], views, critical: true, priority: 0, reserve: 8, minSample: Infinity }
  assert.equal(backupFor(input).chosen, 'd')
  assert.deepEqual(backupFor(input).skipped, [{ id: 'a', reason: 'excluded' }, { id: 'c', reason: 'reserve' }])
  assert.equal(backupFor({ ...input, allowLocalFallback: 'true' }).chosen, 'd')
  assert.equal(backupFor({ ...input, allowLocalFallback: true }).chosen, 'b')
})

test('critical code routing preserves reserve and keeps critical scoring', () => {
  const views = [view('a', { stats: steady }), view('b', { stats: better, cost: 'free' }), view('c')]
  views[2].limits = { daily: [{ unit: 'code-attempts', remaining: 8 }] }
  // Load the routing function without starting the server or importing its runtime dependencies.
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
  const source = server.slice(server.indexOf('function codeRouting('), server.indexOf('function codeTakeReason('))
  const codeRouting = runInNewContext(source + '\ncodeRouting', {
    AGENTS: views, routingView: helper => helper, CODE_RESERVE: 8,
    rules: { canReadProject: () => true }, Date: { now: () => now },
  })
  const job = { preserveReserve: true }
  const baseOrder = ['a', 'b', 'c']
  const routing = codeRouting(kind, baseOrder, 2, [], job)
  assert.equal(routing.priority, 0)
  assert.equal(routing.critical, true)
  const routed = routeTask(routing)
  assert.deepEqual(routed.order, ['a', 'b'])
  assert.deepEqual(routed.reasons, [])
  assert.deepEqual(routed.skipped, [{ id: 'c', reason: 'reserve' }])
  assert.equal(routeTask(codeRouting(kind, baseOrder, 0, [], job)).chosen, 'b')
})

test('critical first-attempt preference ignores holds and excludes free helpers', () => {
  const views = [view('local', { cost: 'free', stats: better }),
    { ...view('preferred', { stats: better }), hold: { kind: 'limit' } },
    view('backup', { stats: steady })]
  const input = { kind, now, critical: true, views, baseOrder: ['local', 'preferred', 'backup'] }
  assert.equal(preferredCriticalHelper(input), 'preferred')
  assert.equal(preferredCriticalHelper({ ...input, views: views.slice(0, 1) }), null)
  assert.equal(preferredCriticalHelper({ ...input, canReadProject: id => id !== 'preferred' }), 'backup')
})
