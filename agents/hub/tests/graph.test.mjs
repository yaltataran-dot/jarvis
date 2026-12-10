import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GraphError, LIMITS, canonicalPath, cancelGraph, createGraph, inputsOf, markRunning, nextBatch, recover, settle, validateGraph, viewOf, writeConflict } from '../graph.mjs'

const n = (id, extra = {}) => ({ id, goal: `goal ${id}`, ...extra })
const mk = (nodes) => createGraph({ id: 'g-1', owner: 'claude', project: 'tech', nodes, createdAt: '2026-12-10T00:00:00Z' })
const start = (g) => { const b = nextBatch(g); b.forEach((x) => markRunning(g, x.id, `j-${x.id}`)); return b.map((x) => x.id) }

test('scenario 3: three independent tasks start together, a fourth waits for a free place', () => {
  const g = mk([n('a'), n('b'), n('c'), n('d')])
  assert.deepEqual(start(g), ['a', 'b', 'c'])
  assert.deepEqual(nextBatch(g), [])
  settle(g, 'b', { ok: true, result: 'B' })
  assert.deepEqual(start(g), ['d'])
})

test('scenario 4: a chain of four dependent tasks runs strictly in order and passes results on', () => {
  const g = mk([n('a'), n('b', { deps: ['a'] }), n('c', { deps: ['b'] }), n('d', { deps: ['c'] })])
  const order = []
  for (let i = 0; i < 4; i++) {
    const ids = start(g)
    assert.equal(ids.length, 1)
    order.push(ids[0])
    assert.deepEqual(inputsOf(g, ids[0]).map((x) => x.result), i ? [`R${i - 1}`] : [])
    settle(g, ids[0], { ok: true, result: `R${i}` })
  }
  assert.deepEqual(order, ['a', 'b', 'c', 'd'])
  assert.equal(g.status, 'done')
})

test('scenario 12: nodes that change the same files never run together; disjoint ones do', () => {
  const g = mk([n('a', { writes: ['src/app'] }), n('b', { writes: ['SRC/app/main.mjs'] }), n('c', { writes: ['docs'] })])
  assert.deepEqual(start(g), ['a', 'c'])
  assert.deepEqual(nextBatch(g), [])
  settle(g, 'a', { ok: true, result: '' })
  assert.deepEqual(start(g), ['b'])
  assert.equal(writeConflict(['a/b'], ['a/bc']), false)
  assert.equal(writeConflict(['a'], ['a/b']), true)
})

test('a path that escapes or is not relative is refused', () => {
  for (const p of ['../x', '/etc/passwd', 'a/../../b', 'C:/x', 'a\\b', '', '.']) assert.equal(canonicalPath(p), null, p)
  assert.throws(() => validateGraph([n('a', { writes: ['../x'] })]), GraphError)
})

test('scenario 22: no cycles, no self-dependency, depth and size are bounded', () => {
  assert.throws(() => validateGraph([n('a', { deps: ['b'] }), n('b', { deps: ['a'] })]), /цикл/)
  assert.throws(() => validateGraph([n('a', { deps: ['a'] })]), /себя/)
  const chain = (len) => Array.from({ length: len }, (_, i) => n(`n${i}`, { deps: i ? [`n${i - 1}`] : [] }))
  assert.doesNotThrow(() => validateGraph(chain(LIMITS.maxDepth)))
  assert.throws(() => validateGraph(chain(LIMITS.maxDepth + 1)), /Глубина/)
  assert.throws(() => validateGraph(Array.from({ length: LIMITS.maxNodes + 1 }, (_, i) => n(`x${i}`))), /Узлов/)
  assert.throws(() => validateGraph([n('a', { deps: ['zz'] })]), /нет узла/)
  assert.throws(() => validateGraph([n('a'), n('a')]), GraphError)
  assert.throws(() => validateGraph([n('a', { executor: 'root' })]), GraphError)
})

test('a failed node skips what depends on it, keeps independent branches, and the graph ends partial', () => {
  const g = mk([n('a'), n('b', { deps: ['a'] }), n('c'), n('d', { deps: ['b', 'c'] })])
  assert.deepEqual(start(g), ['a', 'c'])
  settle(g, 'a', { ok: false, reason: 'boom' })
  assert.deepEqual(g.nodes.map((x) => x.state), ['failed', 'skipped', 'running', 'skipped'])
  settle(g, 'c', { ok: true, result: 'C' })
  assert.equal(g.status, 'partial')
})

test('an explicit partial join runs on the successful inputs only', () => {
  const g = mk([n('a'), n('b'), n('j', { deps: ['a', 'b'], join: 'partial' })])
  start(g)
  settle(g, 'a', { ok: false, reason: 'x' })
  assert.deepEqual(nextBatch(g), [])
  settle(g, 'b', { ok: true, result: 'B' })
  assert.deepEqual(start(g), ['j'])
  assert.deepEqual(inputsOf(g, 'j').map((x) => x.id), ['b'])
  const dead = mk([n('a'), n('j', { deps: ['a'], join: 'partial' })])
  start(dead)
  settle(dead, 'a', { ok: false, reason: 'x' })
  assert.equal(dead.nodes[1].state, 'skipped')
})

test('scenario 21: after a restart finished jobs are settled, a lost job is failed, nothing is launched twice', () => {
  const g = mk([n('a'), n('b'), n('c', { deps: ['a', 'b'] })])
  start(g)
  const changed = recover(g, new Map([['j-a', { final: true, ok: true, result: 'A' }]]))
  assert.equal(changed, true)
  assert.deepEqual(g.nodes.map((x) => x.state), ['done', 'failed', 'skipped'])
  assert.equal(g.nodes[1].reason, 'unknown-outcome')
  assert.equal(markRunning(g, 'a', 'j-again'), false)
  const h = mk([n('a'), n('b')])
  start(h)
  assert.equal(recover(h, new Map([['j-a', { final: false }], ['j-b', { final: false }]])), false)
  assert.equal(markRunning(h, 'a', 'j-x'), false)
})

test('owner cancel: pending nodes are cancelled, running ones are returned for their jobs to stop', () => {
  const g = mk([n('a'), n('b', { deps: ['a'] })])
  start(g)
  assert.deepEqual(cancelGraph(g).map((x) => x.id), ['a'])
  assert.deepEqual(g.nodes.map((x) => x.state), ['running', 'cancelled'])
  assert.equal(g.status, 'cancelling')
  settle(g, 'a', { ok: false, reason: 'cancelled' })
  recover(g, new Map())
  assert.equal(g.status, 'cancelled')
})

test('the view carries no more than a short preview of a result', () => {
  const g = mk([n('a')])
  start(g)
  settle(g, 'a', { ok: true, result: 'x'.repeat(5000) })
  assert.equal(viewOf(g).nodes[0].resultPreview.length, 200)
})

test('review findings: a root partial join, a stale outcome, a second cancel, folded names, the input budget', () => {
  assert.throws(() => validateGraph([n('a', { join: 'partial' })]), /без зависимостей/)
  const g = mk([n('a')])
  start(g)
  assert.equal(settle(g, 'a', { ok: true, result: 'late' }, 'j-other'), false)
  assert.equal(g.nodes[0].state, 'running')
  assert.equal(settle(g, 'a', { ok: true, result: 'ok' }, 'j-a'), true)
  assert.deepEqual(cancelGraph(g), [])
  assert.equal(g.status, 'done')
  assert.equal(canonicalPath('Σ/x'), canonicalPath('ς/x'))
  assert.equal(canonicalPath('Ａ/ｂ'), 'a/b')
  const big = mk([n('a'), n('b'), n('c', { deps: ['a', 'b'] })])
  start(big)
  settle(big, 'a', { ok: true, result: 'x'.repeat(30000) })
  settle(big, 'b', { ok: true, result: 'y'.repeat(30000) })
  const inputs = inputsOf(big, 'c')
  assert.ok(inputs.reduce((s, i) => s + i.result.length, 0) <= 24000)
  assert.ok(inputs.every((i) => i.cut))
})
