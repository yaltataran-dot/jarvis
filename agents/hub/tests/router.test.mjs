import test from 'node:test'
import assert from 'node:assert/strict'
import { routeTask, skipReason, failureRate, resolveProject, backupFor, SKIP } from '../router.mjs'

const view = (id, { mode = 'auto', categories = ['code', 'fix', 'review', 'docs', 'text'], security = ['sandboxed'], status = 'ready',
  hold = null, remaining = null, limited = [], stats = null } = {}) => ({
  descriptor: { id, execution: { mode }, categories, security },
  status, hold,
  limits: { daily: remaining === null ? [] : [{ unit: 'code-attempts', remaining }], limitedCategories: limited },
  stats,
})
const stat = (kind, success, failure) => ({ categories: { [kind]: { success: { count: success }, failure: { count: failure } } } })

test('scenario 5 [REAL]: the first allowed helper in the configured order is chosen, with no model involved', () => {
  const r = routeTask({ kind: 'review', baseOrder: ['antigravity', 'codex'], views: [view('codex'), view('antigravity', { status: 'unavailable' })] })
  assert.equal(r.chosen, 'codex')
  assert.deepEqual(r.skipped, [{ id: 'antigravity', reason: SKIP.unavailable }])
})

test('scenario 1 [REAL]: a simple task goes to one helper that has the category', () => {
  const r = routeTask({ kind: 'docs', baseOrder: ['qwen', 'codex'], views: [view('qwen', { categories: ['docs', 'text'], security: ['simple-read'] }), view('codex')] })
  assert.deepEqual(r.order, ['qwen', 'codex'])
})

test('every skip has a code: manual, no category, hold, limit, unknown helper, excluded', () => {
  const views = [view('chatgpt', { mode: 'manual' }), view('qwen', { categories: ['text'] }), view('gpt', { hold: { kind: 'limit' } }),
    view('codex', { limited: ['code'] }), view('dot', { remaining: 0 })]
  const r = routeTask({ kind: 'code', baseOrder: ['chatgpt', 'qwen', 'gpt', 'codex', 'dot', 'ghost', 'x'], views: [...views, view('x')], exclude: ['x'] })
  assert.deepEqual(Object.fromEntries(r.skipped.map(s => [s.id, s.reason])), {
    chatgpt: 'not-auto', qwen: 'no-category', gpt: 'hold', codex: 'limit', dot: 'limit', ghost: 'unknown-helper', x: 'excluded' })
  assert.equal(r.chosen, null)
})

test('a write kind never goes to a helper without the sandbox', () => {
  assert.equal(skipReason(view('plain', { security: [] }), { kind: 'fix' }), SKIP.notSandboxed)
  assert.equal(skipReason(view('plain', { security: [] }), { kind: 'review' }), null)
})

test('the owner reserve: background work leaves the last attempts, normal and critical work does not', () => {
  const v = view('codex', { remaining: 8 })
  assert.equal(skipReason(v, { kind: 'code', priority: 0, reserve: 8 }), SKIP.reserve)
  assert.equal(skipReason(v, { kind: 'code', priority: 1, reserve: 8 }), null)
  assert.equal(skipReason(v, { kind: 'code', priority: 0, reserve: 8, critical: true }), null)
  assert.equal(skipReason(view('codex', { remaining: 9 }), { kind: 'code', priority: 0, reserve: 8 }), null)
  assert.equal(skipReason(view('codex', { remaining: 0 }), { kind: 'code', priority: 2 }), SKIP.limit)
})

test('statistics promote a later helper only on a clear difference and a big enough sample', () => {
  const bad = view('a', { stats: stat('code', 2, 8) })
  const good = view('b', { stats: stat('code', 9, 1) })
  assert.equal(failureRate(view('a', { stats: stat('code', 1, 2) }), 'code', 5), null)
  assert.equal(routeTask({ kind: 'code', baseOrder: ['a', 'b'], views: [bad, good] }).chosen, 'b')
  assert.equal(routeTask({ kind: 'code', baseOrder: ['a', 'b'], views: [bad, good] }).promoted, 'b')
  assert.equal(routeTask({ kind: 'code', baseOrder: ['a', 'b'], views: [view('a', { stats: stat('code', 7, 3) }), good] }).chosen, 'a')
  assert.equal(routeTask({ kind: 'code', baseOrder: ['a', 'b'], views: [bad, view('b', { stats: stat('code', 2, 1) })] }).chosen, 'a')
})

test('cancelled runs are not counted as failures', () => {
  const v = view('a', { stats: { categories: { code: { success: { count: 5 }, cancelled: { count: 50 } } } } })
  assert.equal(failureRate(v, 'code', 5), 0)
})

test('scenario 9 [REAL, pure]: the backup is never the failed helper nor one already tried, and passes the same checks', () => {
  const views = [view('codex'), view('antigravity'), view('qwen', { categories: ['docs'], security: [] })]
  const r = backupFor({ failed: 'codex', tried: [], kind: 'review', baseOrder: ['codex', 'antigravity', 'qwen'], views })
  assert.deepEqual(r.order, ['antigravity'])
  assert.deepEqual(backupFor({ failed: 'codex', tried: ['antigravity'], kind: 'review', baseOrder: ['codex', 'antigravity'], views }).order, [])
  assert.equal(backupFor({ failed: 'codex', kind: 'fix', baseOrder: ['codex', 'qwen'], views }).chosen, null)
})

test('routing does not mutate its input and is deterministic', () => {
  const views = [view('a'), view('b')]
  const copy = JSON.stringify(views)
  const one = routeTask({ kind: 'code', baseOrder: ['a', 'b'], views })
  assert.deepEqual(routeTask({ kind: 'code', baseOrder: ['a', 'b'], views }), one)
  assert.equal(JSON.stringify(views), copy)
})

test('project: explicit wins; one project of the memory is taken; several or none are asked, never guessed', () => {
  assert.deepEqual(resolveProject({ explicit: 'jarvis' }), { project: 'jarvis' })
  assert.deepEqual(resolveProject({ explicit: 'nope' }), { error: 'bad-project' })
  assert.deepEqual(resolveProject({ refProjects: ['tech', 'tech'] }), { project: 'tech' })
  assert.deepEqual(resolveProject({ refProjects: ['tech', 'jarvis'] }), { needsProject: true, candidates: ['tech', 'jarvis'] })
  assert.equal(resolveProject({ askWhenUnknown: true }).needsProject, true)
  assert.deepEqual(resolveProject({}), { project: 'tech' })
})

test('old statistics (no run for 30+ days) do not steer routing', () => {
  const old = '2026-01-01T00:00:00Z'
  const bad = view('a', { stats: { ...stat('code', 2, 8), lastFailure: old } })
  const good = view('b', { stats: { ...stat('code', 9, 1), lastSuccess: '2026-12-09T00:00:00Z' } })
  const now = Date.parse('2026-12-10T00:00:00Z')
  assert.equal(failureRate(bad, 'code', 5, now), null)
  assert.equal(routeTask({ kind: 'code', baseOrder: ['a', 'b'], views: [bad, good], now }).chosen, 'a')
})

test('an infinite minimum sample (explicit prefer/only) disables promotion', () => {
  const bad = view('a', { stats: stat('code', 2, 8) })
  const good = view('b', { stats: stat('code', 9, 1) })
  assert.equal(routeTask({ kind: 'code', baseOrder: ['a', 'b'], views: [bad, good], minSample: Infinity }).chosen, 'a')
})
