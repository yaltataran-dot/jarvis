import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { createLifecycle, fromLegacy, LifecycleRefused, STATES, TERMINAL, TRANSITIONS } from '../jobLifecycle.mjs'

const expected = {
  CREATED: 'QUEUED CANCELLED FAILED',
  QUEUED: 'CLAIMED RUNNING PAUSED CANCELLED FAILED TIMEOUT REVIEW',
  CLAIMED: 'RUNNING QUEUED RETRY CANCELLED FAILED TIMEOUT PAUSED',
  RUNNING: 'COMPLETED FAILED CANCELLED TIMEOUT RETRY PAUSED REVIEW',
  PAUSED: 'QUEUED RUNNING CANCELLED FAILED TIMEOUT',
  RETRY: 'QUEUED CANCELLED FAILED TIMEOUT',
  REVIEW: 'COMPLETED FAILED CANCELLED QUEUED TIMEOUT REVIEW',
  COMPLETED: '',
  FAILED: '',
  CANCELLED: '',
  TIMEOUT: '',
}

function fixture(t) {
  const dir = fs.mkdtempSync('.job-lifecycle-test-')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const warnings = []
  let at = Date.parse('2026-01-01T00:00:00Z')
  const options = { now: () => at, log: message => warnings.push(message), rules: () => ({ seq: 9, fingerprint: 'rules-hash' }) }
  return { dir, options, warnings, advance: ms => { at += ms }, ...createLifecycle(dir, options) }
}

test('state table and all 121 transition pairs', t => {
  const lifecycle = fixture(t)
  assert.deepEqual(STATES, Object.keys(expected))
  assert.deepEqual(TERMINAL, ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT'])
  assert(Object.isFrozen(STATES) && Object.isFrozen(TERMINAL) && Object.isFrozen(TRANSITIONS))
  for (const from of STATES) {
    const targets = expected[from] ? expected[from].split(' ') : []
    assert.deepEqual(TRANSITIONS[from], targets)
    assert(Object.isFrozen(TRANSITIONS[from]))
    for (const to of STATES) {
      const job = { id: `${from}-${to}`, lifecycle: { state: from, seq: 4, attempt: 2 } }
      const before = structuredClone(job)
      const allowed = targets.includes(to)
      assert.equal(lifecycle.canTransition(from, to), allowed)
      if (allowed) {
        const ctx = from === 'QUEUED' && to === 'REVIEW' ? { actor: 'recovery', reason: 'unknown-outcome' }
          : { actor: from === 'REVIEW' && to === 'QUEUED' ? 'owner' : 'hub' }
        assert.deepEqual(lifecycle.transition(job, to, ctx), { ok: true, from, to })
        assert.equal(job.lifecycle.state, to)
        assert.equal(job.lifecycle.seq, 5)
        assert.equal(job.status, lifecycle.legacyStatus(to, job))
      } else {
        assert.throws(() => lifecycle.transition(job, to), LifecycleRefused)
        assert.deepEqual(job, before)
      }
      const [entry] = lifecycle.read(job.id)
      assert.equal(entry.event, allowed ? 'transition' : 'violation')
      assert.equal(entry.seq, allowed ? 5 : 4)
      assert.deepEqual(entry.rules, { seq: 9, fingerprint: 'rules-hash' })
    }
  }
  assert.equal(fs.statSync(lifecycle.journalPath).mode & 0o777, 0o600)
})

test('owner must requeue REVIEW and historical compatibility reasons cannot bypass the table', t => {
  const lifecycle = fixture(t)
  for (const [from, to, reason, actor = 'recovery'] of [
    ['TIMEOUT', 'REVIEW', 'renewed-approval'], ['FAILED', 'REVIEW', 'unknown-outcome'],
    ['RUNNING', 'CLAIMED', 'dot-claim'], ['QUEUED', 'RETRY', 'handoff'], ['PAUSED', 'RETRY', 'handoff'],
    ['REVIEW', 'QUEUED', 'restart'], ['QUEUED', 'REVIEW', 'restart'],
    ['QUEUED', 'REVIEW', 'unknown-outcome', 'hub'],
  ]) {
    const job = { id: from, lifecycle: { state: from, seq: 4, attempt: 2 },
      workflow: { dispatched: true } }
    const before = structuredClone(job)
    assert.throws(() => lifecycle.transition(job, to, { reason, actor }), LifecycleRefused)
    assert.deepEqual(job, before)
    assert.equal(lifecycle.read(job.id).at(-1).event, 'violation')
  }
})

test('reconciliation preserves an old non-owner requeue in history without applying it', t => {
  const { dir, journalPath, options } = fixture(t)
  const job = { id: 'review', lifecycle: { state: 'REVIEW', seq: 4, attempt: 1 } }
  const entry = { job: job.id, seq: 5, from: 'REVIEW', to: 'QUEUED', event: 'transition', actor: 'recovery' }
  fs.writeFileSync(journalPath, JSON.stringify(entry) + '\n')
  const lifecycle = createLifecycle(dir, options)
  lifecycle.reconcile([job])
  assert.equal(job.lifecycle.state, 'REVIEW')
  assert.deepEqual(lifecycle.history(job.id), [entry])
  lifecycle.transition(job, 'QUEUED', { actor: 'owner' })
  assert.equal(job.lifecycle.seq, 6)
})

test('legacy statuses and their field-dependent mappings', () => {
  const cases = [
    ['created', 'CREATED'], ['queued', 'QUEUED'], ['running', 'RUNNING'], ['done', 'COMPLETED'],
    ['failed', 'FAILED'], ['error', 'FAILED'], ['unauthorized', 'FAILED'], ['limit', 'FAILED'],
    ['interrupted', 'FAILED'], ['cancelled', 'CANCELLED'], ['expired', 'TIMEOUT'], ['deadline', 'TIMEOUT'],
    ['expired', 'REVIEW', { workflow: { confirmation: {} } }, 'expired'],
    ['waiting-confirmation', 'REVIEW', {}, 'action-approval'], ['partial', 'COMPLETED'],
    ['queued', 'PAUSED', { rulesBlocked: true }, 'rules-blocked'],
    ['queued', 'PAUSED', { agentHold: true }, 'agent-hold'],
    ['queued', 'PAUSED', { workflowWait: true }, 'workflow-wait'],
    ['queued', 'RETRY', { leaseReleased: true }, 'returned-to-queue'],
    ['queued', 'RETRY', { resumeDot: true }, 'returned-to-queue'],
    ['queued', 'RETRY', { agent: 'dot', tried: [{ agent: 'gpt' }, { agent: 'dot' }] }, 'returned-to-queue'],
    ['running', 'CLAIMED', { agent: 'dot', acceptedAt: '2026-01-01' }],
    ['running', 'CLAIMED', { agent: 'chatgpt', inboxClaim: {} }],
    ['running', 'RUNNING', { agent: 'dot', acceptedAt: '2026-01-01', startedAt: '2026-01-02' }],
    ['interrupted', 'REVIEW', { workflowWrites: { write: { status: 'started' } } }, 'unknown-outcome'],
  ]
  for (const [status, state, fields, reason = null] of cases) {
    const job = Object.freeze({ status, ...fields })
    const lifecycle = fromLegacy(job)
    assert.equal(lifecycle.state, state)
    assert.equal(lifecycle.reason, reason)
    assert.equal(lifecycle.seq, 0)
    assert.equal(lifecycle.partial, status === 'partial' ? true : undefined)
  }
})

test('two concurrent claims on the current snapshot have one winner', async t => {
  const lifecycle = fixture(t)
  const first = { id: 'a', status: 'queued' }
  const results = await Promise.all([
    Promise.resolve().then(() => lifecycle.claim(first, 'one', { leaseMs: 100 })),
    Promise.resolve().then(() => lifecycle.claim(first, 'two', { leaseMs: 100 })),
  ])
  assert.equal(results.filter(result => result.ok).length, 1)
  assert.equal(first.lease.holder, 'one')
  assert.equal(first.status, 'running')
  assert.equal(lifecycle.read('a').length, 1)
})

test('renewal checks the holder and lease expiry retries or times out', t => {
  const lifecycle = fixture(t)
  const retry = { id: 'retry', status: 'queued', attempts: 1, maxAttempts: 3 }
  const attempts = { id: 'attempts', status: 'queued', attempts: 2, maxAttempts: 2 }
  const deadline = { id: 'deadline', status: 'queued', deadlineAt: '2026-01-01T00:00:00.100Z' }
  const jobs = [retry, attempts, deadline]
  for (const job of jobs) lifecycle.claim(job, 'worker', { leaseMs: 100 })
  lifecycle.transition(retry, 'RUNNING')
  lifecycle.advance(50)
  assert.equal(lifecycle.renew(retry, 'other'), false)
  assert.equal(lifecycle.renew(retry, 'worker'), true)
  lifecycle.advance(50)
  assert.deepEqual(lifecycle.expireLeases(jobs), [{ job: attempts, action: 'timeout' }, { job: deadline, action: 'timeout' }])
  lifecycle.advance(50)
  assert.equal(lifecycle.renew(retry, 'worker'), false)
  assert.deepEqual(lifecycle.expireLeases(jobs), [{ job: retry, action: 'retry' }])
  assert.equal(retry.lifecycle.attempt, 2)
  assert.equal(retry.lease, undefined)
  lifecycle.transition(retry, 'QUEUED')
  assert.equal(lifecycle.claim(retry, 'worker').ok, true)
  assert.equal(retry.lifecycle.attempt, 3)
  assert.equal(attempts.lifecycle.state, 'TIMEOUT')
  assert.equal(deadline.lifecycle.state, 'TIMEOUT')
})

test('directory fsync failure leaves the job and readable journal unchanged', t => {
  const lifecycle = fixture(t)
  const job = { id: 'a', status: 'created' }
  const before = structuredClone(job)
  const sync = fs.fsyncSync
  t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error('injected fsync error')
    sync(fd)
  })
  assert.throws(() => lifecycle.transition(job, 'QUEUED'), LifecycleRefused)
  assert.deepEqual(job, before)
  assert.deepEqual(lifecycle.readAll(), [])
})

test('failed fsync and rollback latch the lifecycle until restart', t => {
  const lifecycle = fixture(t)
  const job = { id: 'one', status: 'queued' }
  const other = { id: 'two', status: 'queued' }
  const failure = new Error('injected file fsync error')
  const sync = t.mock.method(fs, 'fsyncSync', () => { throw failure })
  const truncate = t.mock.method(fs, 'ftruncateSync', () => { throw new Error('injected truncate error') })
  assert.throws(() => lifecycle.transition(job, 'RUNNING'), { name: 'LifecycleRefused', cause: failure })
  assert.equal(job.lifecycle, undefined)
  assert.deepEqual(lifecycle.history(job.id), [])
  assert.equal(truncate.mock.callCount(), 1)
  sync.mock.restore()
  truncate.mock.restore()
  const size = fs.statSync(lifecycle.journalPath).size
  assert.throws(() => lifecycle.transition(other, 'RUNNING'), { name: 'LifecycleRefused', cause: failure })
  assert.throws(() => lifecycle.claim(other, 'worker'), { name: 'LifecycleRefused', cause: failure })
  assert.equal(other.lifecycle, undefined)
  assert.equal(fs.statSync(lifecycle.journalPath).size, size)
  assert.equal(createLifecycle(lifecycle.dir, lifecycle.options).transition(other, 'RUNNING').ok, true)
})

test('rotation keeps five archives and preserves per-job sequence across restart', t => {
  let lifecycle = fixture(t)
  const job = { id: 'rotating', status: 'created' }
  lifecycle.transition(job, 'QUEUED')
  const snapshot = structuredClone(job)
  const bytes = 8 * 1024 * 1024
  const path = lifecycle.journalPath
  const { dir, options } = lifecycle
  for (let i = 1; i <= 6; i++) {
    // A sparse tail reaches the rotation boundary without thousands of journal fsyncs.
    const size = fs.statSync(path).size
    fs.truncateSync(path, bytes)
    lifecycle.transition(job, i % 2 ? 'PAUSED' : 'QUEUED')
    fs.truncateSync(`${dir}/job-transitions.${i}.jsonl`, size)
    assert.equal(job.lifecycle.seq, i + 1)
    assert(fs.statSync(path).size < bytes)
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), [
    ...[2, 3, 4, 5, 6].map(number => `job-transitions.${number}.jsonl`), 'job-transitions.jsonl',
  ])
  lifecycle = createLifecycle(dir, options)
  lifecycle.reconcile([snapshot])
  assert.deepEqual(lifecycle.history(job.id).map(entry => entry.seq), [2, 3, 4, 5, 6, 7])
  assert.equal(snapshot.lifecycle.seq, 1)
  assert.equal(snapshot.lifecycle.state, 'QUEUED')
  const read = t.mock.method(fs, 'readSync', () => { throw new Error('unexpected journal read') })
  assert.equal(lifecycle.history(job.id, 2).at(-1).seq, 7)
  assert.deepEqual(lifecycle.overviewEntries([job.id], false), [])
  assert.equal(read.mock.callCount(), 0)
  read.mock.restore()
  lifecycle.transition(snapshot, 'RUNNING')
  assert.equal(snapshot.lifecycle.seq, 8)
})

test('history reads evicted terminal jobs from retained archives on demand', t => {
  const { dir, options } = fixture(t)
  const entries = Array.from({ length: 201 }, (_, i) =>
    ({ event: 'transition', job: `old-${i}`, seq: 1, from: 'RUNNING', to: 'FAILED' }))
  fs.writeFileSync(`${dir}/job-transitions.1.jsonl`, entries.map(entry => JSON.stringify(entry) + '\n').join(''))
  const lifecycle = createLifecycle(dir, options)
  assert.deepEqual(lifecycle.overviewEntries(['old-0', 'old-200'], false), [entries.at(-1)])
  assert.deepEqual(lifecycle.history('old-0', 100), [entries[0]])
})

test('journal hashes partial answers and skips a truncated tail before and after append', t => {
  const lifecycle = fixture(t)
  const job = { id: 'a', status: 'created' }
  const answer = 'private partial answer'
  lifecycle.transition(job, 'QUEUED', { intermediate: { note: 'progress', text: answer } })
  fs.appendFileSync(lifecycle.journalPath, '{"seq":')
  const [entry] = lifecycle.readAll()
  assert.deepEqual(entry.intermediate, {
    length: Buffer.byteLength(answer), sha256: createHash('sha256').update(answer).digest('hex'),
  })
  assert(!fs.readFileSync(lifecycle.journalPath, 'utf8').includes(answer))
  assert.equal(lifecycle.warnings.length, 1)
  lifecycle.transition(job, 'RUNNING')
  assert.deepEqual(lifecycle.read('a').map(entry => entry.seq), [1, 2])
})

test('running output is journaled as metadata without advancing lifecycle or history', t => {
  const lifecycle = fixture(t)
  const job = { id: 'output', status: 'queued' }
  const output = Buffer.from('private output ё')
  assert.equal(lifecycle.recordOutput(job, output), false)
  lifecycle.transition(job, 'RUNNING')
  const before = structuredClone(job)
  assert.equal(lifecycle.recordOutput(job, output), true)
  assert.deepEqual(job, before)
  assert.deepEqual(lifecycle.read(job.id).at(-1), {
    event: 'intermediate', job: job.id, seq: job.lifecycle.seq, at: job.lifecycle.since,
    intermediate: { length: output.length, sha256: createHash('sha256').update(output).digest('hex') },
  })
  assert.equal(lifecycle.history(job.id, 100).length, 1)
  assert(!fs.readFileSync(lifecycle.journalPath, 'utf8').includes(output.toString()))
})

test('reconcile preserves a stale snapshot and records a missing job once', t => {
  const lifecycle = fixture(t)
  const missing = { id: 'missing', status: 'created' }
  const job = { id: 'a', status: 'created' }
  const snapshot = structuredClone(job)
  lifecycle.transition(missing, 'QUEUED')
  lifecycle.transition(job, 'QUEUED')
  const seen = []
  lifecycle.reconcile([snapshot], { onOrphan: entry => seen.push(entry.job) })
  lifecycle.reconcile([snapshot], { onOrphan: entry => seen.push(entry.job) })
  assert.deepEqual(snapshot, { id: job.id, status: 'created' })
  assert.equal(lifecycle.read(job.id).filter(entry => entry.event === 'diverged').length, 1)
  assert.deepEqual(seen, ['missing'])
  assert.equal(lifecycle.read('missing').at(-1).outcome, 'orphan-recovered')
})

test('journal-only approvals, review and renewals leave confirmation fields intact', t => {
  const lifecycle = fixture(t)
  const snapshots = []
  for (const [id, from, to, ctx] of [
    ['approval', 'REVIEW', 'QUEUED', { actor: 'owner' }],
    ['review', 'RUNNING', 'REVIEW', { reason: 'action-approval' }],
    ['renewal', 'REVIEW', 'REVIEW', { actor: 'owner', reason: 'renewed' }],
  ]) {
    const job = { id, lifecycle: { state: from, seq: 4, attempt: 1 }, workflow: {} }
    if (from === 'REVIEW') job.workflow.confirmation = { code: 'old', until: 1 }
    const snapshot = structuredClone(job)
    lifecycle.transition(job, to, ctx)
    snapshots.push(snapshot)
    lifecycle.reconcile(snapshots)
    assert.equal(snapshot.lifecycle.state, from)
    assert.equal(snapshot.lifecycle.seq, 4)
    assert.deepEqual(snapshot.workflow, job.workflow)
    const { journalSeq, journalState, snapshotSeq, snapshotState } = lifecycle.read(id).at(-1)
    assert.deepEqual([journalSeq, journalState, snapshotSeq, snapshotState], [5, to, 4, from])
  }
})

test('reconcile honours only owner cancellations of nonterminal snapshots', t => {
  const lifecycle = fixture(t)
  const snapshots = ['owner', 'hub', 'terminal'].map(actor => {
    const job = { id: actor, status: 'queued' }
    lifecycle.transition(job, 'RUNNING', { attempt: 1 })
    const snapshot = structuredClone(job)
    if (actor === 'terminal') {
      snapshot.lifecycle.state = 'COMPLETED'
      snapshot.status = 'done'
      delete snapshot.lease
    }
    lifecycle.transition(job, 'CANCELLED', { actor: actor === 'hub' ? 'hub' : 'owner' })
    if (actor === 'owner') snapshot.lifecycle.seq = job.lifecycle.seq + 1
    return snapshot
  })
  const before = structuredClone(snapshots)
  const cancelled = []
  lifecycle.reconcile(snapshots, { onCancel: job => cancelled.push(job.id) })
  lifecycle.reconcile(snapshots, { onCancel: job => cancelled.push(job.id) })
  assert.deepEqual(cancelled, ['owner'])
  assert.equal(snapshots[0].lifecycle.state, 'CANCELLED')
  assert.equal(snapshots[0].lease, undefined)
  assert.equal(snapshots[0].lifecycle.seq, before[0].lifecycle.seq)
  assert.deepEqual(snapshots.slice(1), before.slice(1))
})

test('cold history and overview share the 8 MiB tail budget across segments', t => {
  const { dir, journalPath, options } = fixture(t)
  const budget = 8 * 1024 * 1024
  const older = `${dir}/job-transitions.1.jsonl`
  const current = { event: 'transition', job: 'new', seq: 1, from: 'RUNNING', to: 'FAILED' }
  fs.writeFileSync(older, JSON.stringify({ ...current, job: 'old' }) + '\n')
  fs.truncateSync(older, budget)
  fs.writeFileSync(journalPath, JSON.stringify(current) + '\n')
  let bytes = 0
  const read = fs.readSync
  t.mock.method(fs, 'readSync', (...args) => {
    const count = read(...args)
    bytes += count
    return count
  })
  const lifecycle = createLifecycle(dir, options)
  assert.deepEqual(lifecycle.overviewEntries(['new'], false), [current])
  assert.equal(bytes, budget)
  bytes = 0
  assert.deepEqual(lifecycle.history('old'), [])
  assert.equal(bytes, budget)
  bytes = 0
  assert.deepEqual(createLifecycle(dir, options).history('old'), [])
  assert.equal(bytes, budget)
})

test('reconcile leaves interrupted snapshots for the dedicated recovery handlers', t => {
  const lifecycle = fixture(t)
  const retry = { id: 'retry', status: 'running', agent: 'gpt' }
  const review = { id: 'review', status: 'running', workflow: { dispatched: true } }
  const remote = { id: 'remote', status: 'running', agent: 'dot' }
  lifecycle.reconcile([retry, review, remote])
  for (const job of [retry, review, remote]) {
    assert.equal(job.lifecycle, undefined)
    assert.equal(job.status, 'running')
  }
  assert.equal(review.workflow.dispatched, true)
})

test('hub state helper journals creation and migration, refuses illegal writes, and fails closed', async t => {
  const { setState } = await import('../jobLifecycle.mjs')
  const lifecycle = fixture(t)
  const queued = { id: 'new', status: 'queued' }
  assert.throws(() => setState(queued, 'done'), /lifecycle journal is required/)
  assert.equal(queued.status, 'queued')
  assert.equal(setState(queued, 'queued', { lifecycle, initial: 'created' }), true)
  assert.deepEqual(lifecycle.read(queued.id).map(entry => entry.to), ['CREATED', 'QUEUED'])
  const before = structuredClone(queued)
  let refusal
  assert.equal(setState(queued, 'done', { lifecycle, onRefused: (_job, error) => { refusal = error } }), false)
  assert(refusal instanceof LifecycleRefused)
  assert.equal(refusal.cause, undefined)
  assert.deepEqual(queued, before)
  assert.equal(lifecycle.read(queued.id).at(-1).event, 'violation')
  const legacy = { id: 'old', status: 'limit' }
  assert.equal(setState(legacy, 'limit', {
    lifecycle, ...fromLegacy(legacy), initial: 'migration', actor: 'recovery', reason: 'migration',
  }), true)
  assert.equal(legacy.status, 'limit')
  assert.equal(lifecycle.read(legacy.id)[0].actor, 'recovery')
  assert.equal(lifecycle.read(legacy.id)[0].reason, 'migration')
  const blocked = createLifecycle(lifecycle.journalPath)
  assert.equal(setState(queued, 'running', { lifecycle: blocked, onRefused: (_job, error) => { refusal = error } }), false)
  assert(refusal.cause)
  assert.deepEqual(queued, before)
})

test('restart completes a persisted local answer, retries safe work, and holds a started write for review', async t => {
  const { recoverJob } = await import('../jobQueue.mjs')
  const { MAX_ATTEMPTS, setState } = await import('../jobLifecycle.mjs')
  const lifecycle = fixture(t)
  const at = '2026-01-01T00:01:00Z'
  const make = (id, fields = {}, attempt = 1) => {
    const job = { id, status: 'queued', agent: 'qwen', type: 'text', items: [{ status: 'running' }], ...fields }
    lifecycle.transition(job, 'RUNNING', { attempt })
    return job
  }
  const answer = make('answer')
  const retry = make('retry')
  const exhausted = make('exhausted', {}, MAX_ATTEMPTS)
  const write = make('write', { workflowWrites: { action: { status: 'started' } } })
  const jobs = structuredClone([answer, retry, exhausted, write])
  lifecycle.reconcile(jobs)
  for (const job of jobs) {
    recoverJob(job, at, () => job.id === 'answer' ? 'Saved answer' : null, String, undefined,
      (target, status, context) => setState(target, status, { ...context, lifecycle }))
  }
  assert.deepEqual(jobs.map(job => job.lifecycle.state), ['COMPLETED', 'QUEUED', 'FAILED', 'REVIEW'])
  assert.equal(jobs[1].lifecycle.attempt, 1)
  assert.equal(jobs[3].lifecycle.reason, 'unknown-outcome')
  assert.equal(jobs[3].status, 'interrupted')
  assert.deepEqual(lifecycle.read('retry').slice(1).map(entry => entry.to), ['RETRY', 'QUEUED'])
  assert.ok(lifecycle.readAll().filter(entry => Date.parse(entry.at) === Date.parse(at)).every(entry => entry.actor === 'recovery'))
})

test('unstarted text handoffs stay queued without consuming an attempt', async t => {
  const { handOffText } = await import('../jobQueue.mjs')
  const { setState } = await import('../jobLifecycle.mjs')
  const lifecycle = fixture(t)
  for (const state of ['QUEUED', 'PAUSED']) {
    const job = { id: state, agent: 'gpt', type: 'text', task: 'Review rainfall patterns',
      status: 'queued', items: [{ status: 'queued' }] }
    lifecycle.transition(job, state, { initial: 'migration' })
    assert.equal(handOffText(job, { id: 'dot', title: 'Dot' }, job.lifecycle.since, 'down', 'Unavailable',
      (target, status, context) => setState(target, status, { ...context, lifecycle })), true)
    assert.equal(job.agent, 'dot')
    assert.equal(job.lifecycle.state, 'QUEUED')
    assert.equal(job.lifecycle.attempt, 0)
    assert.ok(lifecycle.read(job.id).every(entry => entry.to !== 'RETRY'))
  }
})

test('Inbox expiry revokes the old claim before the next attempt', async t => {
  const { refreshInboxJob } = await import('../jobQueue.mjs')
  const { setState } = await import('../jobLifecycle.mjs')
  const lifecycle = fixture(t)
  const job = { id: 'inbox', status: 'queued', agent: 'chatgpt', items: [{ status: 'running' }] }
  lifecycle.claim(job, 'first')
  job.inboxClaim = 'old-claim'
  job.acceptedAt = job.lease.renewedAt
  assert.equal(refreshInboxJob(job, job.lease.expiresAt,
    (target, status, context) => setState(target, status, { ...context, lifecycle })), true)
  assert.equal(job.inboxClaim, undefined)
  assert.equal(job.lifecycle.state, 'QUEUED')
  assert.equal(job.lifecycle.attempt, 1)
  lifecycle.claim(job, 'second')
  assert.equal(job.lease.holder, 'second')
  assert.equal(lifecycle.read(job.id).filter(entry => entry.to === 'COMPLETED').length, 0)
})

test('terminal journal entries ahead of the snapshot never restore a result', t => {
  const lifecycle = fixture(t)
  const snapshots = TERMINAL.map(target => {
    const job = { id: target, status: 'queued', agent: 'gpt' }
    lifecycle.transition(job, 'RUNNING', { attempt: 1 })
    const snapshot = structuredClone(job)
    lifecycle.transition(job, target)
    return snapshot
  })
  const recovered = structuredClone(snapshots)
  lifecycle.reconcile(recovered)
  lifecycle.reconcile(recovered)
  assert.deepEqual(recovered, snapshots)
  for (const job of recovered) {
    const divergence = lifecycle.read(job.id).filter(entry => entry.event === 'diverged')
    assert.equal(divergence.length, 1)
    lifecycle.transition(job, job.id)
    assert.ok(job.lifecycle.seq > divergence[0].seq)
  }
})

test('SIGKILL after writing work preserves the copy for review and retries read-only work', async t => {
  const { recoverJob, recoverLease } = await import('../jobQueue.mjs')
  const { setState } = await import('../jobLifecycle.mjs')
  const lifecycle = fixture(t)
  const make = (id, fields) => {
    const job = { id, status: 'queued', agent: 'codex', type: 'code',
      tried: [{ agent: 'codex' }], items: [{ status: 'running' }], ...fields }
    lifecycle.transition(job, 'RUNNING', { attempt: 1 })
    return job
  }
  const jobs = [make('write', {}), make('read', { readOnly: true }),
    make('output', { readOnly: true, outFile: 'report.md' }), make('expired', {})]
  fs.mkdirSync(lifecycle.dir + '/work')
  fs.writeFileSync(lifecycle.dir + '/state.json', JSON.stringify(jobs))
  const child = spawnSync(process.execPath, ['-e', `
    require('node:fs').writeFileSync(process.argv[1], 'partial edit')
    process.kill(process.pid, 'SIGKILL')
  `, lifecycle.dir + '/work/file'])
  assert.equal(child.signal, 'SIGKILL')
  const recovered = JSON.parse(fs.readFileSync(lifecycle.dir + '/state.json'))
  lifecycle.reconcile(recovered)
  const at = jobs[0].lease.expiresAt
  const change = (job, status, context) => setState(job, status, { ...context, lifecycle })
  for (const job of recovered.slice(0, 3)) recoverJob(job, at, () => null, String, undefined, change)
  assert.equal(recoverLease(recovered[3], at, change), true)
  assert.deepEqual(recovered.map(job => job.lifecycle.state), ['REVIEW', 'QUEUED', 'REVIEW', 'REVIEW'])
  for (const job of [recovered[0], recovered[2], recovered[3]]) {
    assert.equal(job.lifecycle.reason, 'unknown-outcome')
    assert.deepEqual(job.tried, [{ agent: 'codex' }])
    assert.equal(lifecycle.read(job.id).some(entry => entry.to === 'RETRY'), false)
  }
  assert.equal(fs.readFileSync(lifecycle.dir + '/work/file', 'utf8'), 'partial edit')
})

test('cancelled jobs cannot expire or restart even if an old lease is present', async t => {
  const { recoverLease, recoverJob } = await import('../jobQueue.mjs')
  const lifecycle = fixture(t)
  const job = { id: 'cancelled', agent: 'codex', type: 'code', status: 'queued', items: [{ status: 'running' }] }
  lifecycle.transition(job, 'RUNNING')
  const lease = job.lease
  lifecycle.transition(job, 'CANCELLED')
  assert.equal(job.lease, undefined)
  const saved = structuredClone({ ...job, lease })
  const fail = () => assert.fail('Cancelled work must never be relaunched')
  assert.deepEqual(lifecycle.expireLeases([saved], Date.parse(lease.expiresAt)), [])
  assert.equal(recoverLease(saved, lease.expiresAt, fail), false)
  recoverJob(saved, lease.expiresAt, fail, String, undefined, fail)
  assert.equal(saved.lifecycle.state, 'CANCELLED')
})

test('Inbox and Dot claim the saved snapshot after restart and reject exhausted jobs', t => {
  const lifecycle = fixture(t)
  for (const [id, options] of [['inbox', {}], ['dot', { reason: 'dot-claim' }]]) {
    const job = { id, status: 'queued', attempts: 2 }
    if (id === 'dot') {
      lifecycle.transition(job, 'QUEUED', { initial: 'created' })
      assert.equal(lifecycle.recordDispatch(job, id), true)
      assert.equal(job.lifecycle.state, 'QUEUED')
      assert.equal(lifecycle.history(job.id).at(-1).seq, job.lifecycle.seq)
    }
    const stale = structuredClone(job)
    assert.equal(lifecycle.claim(job, id, { ...options, attempt: 3 }).ok, true)
    const restarted = createLifecycle(lifecycle.dir, lifecycle.options)
    restarted.reconcile([stale])
    assert.equal((stale.lifecycle ?? fromLegacy(stale)).state, 'QUEUED')
    assert.equal(restarted.claim(stale, id, { ...options, attempt: 3 }).ok, true)
    assert.ok(stale.lifecycle.seq > job.lifecycle.seq)
    assert.equal(restarted.claim(stale, id, options).ok, false)
    const exhausted = { id: id + '-exhausted', status: 'queued', attempts: 3 }
    if (id === 'dot') lifecycle.transition(exhausted, 'QUEUED', { initial: 'created' })
    assert.equal(restarted.claim(exhausted, id, options).ok, false)
  }
})

async function workflowFixture(t) {
  const { registerHooks } = await import('node:module')
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('/workflows.mjs?write-restart')) {
        if (specifier === './agents/connectorGrants.mjs') return { url: 'fixture:grants', shortCircuit: true }
        if (specifier === './mailFiles.mjs') return { url: 'fixture:mail', shortCircuit: true }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      const source = {
        'fixture:grants': 'export const WRITE_EFFECTS = ["send"]',
        'fixture:mail': 'export const EMAIL = /@/, attachmentsMatch = () => true, extrasKey = String, recipientsOf = () => [], sentAttachments = () => []',
      }[url]
      return source ? { format: 'module', source, shortCircuit: true } : next(url, context)
    },
  })
  t.after(() => hooks.deregister())
  return import('../workflows.mjs?write-restart')
}

test('workflow startup reviews a previously started write and never invokes it again', async t => {
  const { setState } = await import('../jobLifecycle.mjs')
  const { createWorkflows } = await workflowFixture(t)
  const { dir, options } = fixture(t)
  const lifecycle = createLifecycle(dir, { ...options, now: Date.now })
  const job = { id: 'write', status: 'queued', items: [{ status: 'queued' }],
    workflow: { steps: [{ effect: 'send' }], next: 0 } }
  lifecycle.transition(job, 'QUEUED', { initial: 'created' })
  const final = {
    id: 'final-write', status: 'done', items: [{ status: 'done' }],
    workflow: { steps: [{ effect: 'send' }], next: 1 },
  }
  lifecycle.transition(final, 'COMPLETED', { initial: 'migration' })
  const expired = {
    id: 'old-draft', status: 'waiting-confirmation', items: [{ status: 'queued' }],
    createdAt: new Date().toISOString(),
    workflow: { steps: [{ effect: 'send' }], next: 0, confirmation: { until: Date.now() - 1, mail: true } },
  }
  lifecycle.transition(expired, 'REVIEW', { initial: 'migration' })
  const state = { jobs: [job, final, expired], workflowWrites: {
    receipt: { jobId: job.id, status: 'started' },
    final: { jobId: final.id, status: 'started' },
  } }
  const workflows = createWorkflows({ state, save() {}, inventory: async () => [],
    invoke: () => assert.fail('A started write must not run again'),
    setState: (target, status, context) => setState(target, status, { ...context, lifecycle }),
  })
  await workflows.tick()
  assert.equal(job.lifecycle.state, 'REVIEW')
  assert.equal(job.lifecycle.reason, 'unknown-outcome')
  assert.equal(job.status, 'interrupted')
  assert.equal(state.workflowWrites.receipt.status, 'started')
  assert.equal(lifecycle.read(job.id).at(-1).actor, 'recovery')
  assert.equal(workflows.cancel(job.id), false)
  assert.equal(workflows.cancel(final.id), false)
  assert.equal(final.lifecycle.state, 'COMPLETED')
  assert.equal(final.status, 'done')
  assert.equal(state.workflowWrites.final.status, 'started')
  assert.deepEqual(lifecycle.history(final.id).map(entry => entry.to), ['COMPLETED'])
  assert.equal(expired.lifecycle.state, 'REVIEW')
  assert.equal(expired.lifecycle.reason, 'expired')
  assert.equal(expired.status, 'expired')
  assert.deepEqual(workflows.voiceOffer(), { reason: 'missing' })
  assert.equal(workflows.cancel(expired.id), false)
  await Promise.resolve()
  expired.createdAt = new Date(Date.now() - 86_400_000).toISOString()
  assert.deepEqual(workflows.voiceOffer(true), { reason: 'missing' })
  await workflows.tick()
  assert.equal(expired.lifecycle.state, 'TIMEOUT')
  assert.equal(expired.lifecycle.reason, 'deadline')
  assert.equal(expired.status, 'expired')
  assert.deepEqual(lifecycle.history(expired.id).map(entry => entry.to), ['REVIEW', 'REVIEW', 'TIMEOUT'])
})

test('an eight-step workflow completes without consuming job attempts', async t => {
  const { setState } = await import('../jobLifecycle.mjs')
  const { composeTool, createWorkflows } = await workflowFixture(t)
  const { dir, options } = fixture(t)
  const lifecycle = createLifecycle(dir, { ...options, now: Date.now })
  const state = { jobs: [] }
  const read = { id: 'tool.read', effect: 'read', permission: 'allowed' }
  const calls = []
  const workflows = createWorkflows({ state, save() {},
    initializeJob: job => setState(job, 'queued', { initial: 'created', lifecycle }),
    inventory: async () => [{ id: 'reader', status: 'ready', underCap: true, tools: [read] }],
    invoke: (_, action) => {
      assert.equal(action.beforeCall(), true)
      calls.push(action.id)
      return { ok: true, text: 'result' }
    },
    setState: (job, status, context) => setState(job, status, { ...context, lifecycle }),
  })
  workflows.create('Eight steps', Array.from({ length: 8 }, (_, i) =>
    ({ id: `step${i}`, tool: i === 3 ? read.id : composeTool.id, effect: 'read', args: { parts: ['text'] } })))
  const [job] = state.jobs
  for (let i = 0; i < 8; i++) {
    await workflows.tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(job.workflow.next, 8)
  assert.equal(job.lifecycle.state, 'COMPLETED')
  assert.deepEqual(calls, [read.id])
  assert.deepEqual(lifecycle.history(job.id).filter(entry => entry.to === 'RUNNING').map(entry => entry.attempt),
    Array(8).fill(0))
})

test('restarting a running read journals requeue and allows only three retries of that step', async t => {
  const { setState } = await import('../jobLifecycle.mjs')
  const { createWorkflows } = await workflowFixture(t)
  const { dir, options } = fixture(t)
  const read = { id: 'tool.read', effect: 'read', permission: 'allowed' }
  let state = { jobs: [] }
  let snapshot
  let calls = 0
  let interruptedRequeue = false
  let lifecycle
  function boot() {
    lifecycle = createLifecycle(dir, { ...options, now: Date.now })
    lifecycle.reconcile(state.jobs)
    return createWorkflows({ state, save() { snapshot = structuredClone(state) },
      initializeJob: job => setState(job, 'queued', { initial: 'created', lifecycle }),
      inventory: async () => [{ id: 'reader', status: 'ready', underCap: true, tools: [read] }],
      invoke: (_, action) => {
        assert.equal(action.beforeCall(), true)
        calls++
        return new Promise(() => {})
      },
      setState: (job, status, context) => {
        if (interruptedRequeue && job.lifecycle?.state === 'RETRY' && status === 'queued') return false
        return setState(job, status, { ...context, lifecycle })
      },
    })
  }
  let workflows = boot()
  workflows.create('Read', [{ ...read, id: 'read', tool: read.id, args: {} }])
  await workflows.tick()
  assert.equal(calls, 1)
  for (let retry = 1; retry <= 4; retry++) {
    state = structuredClone(snapshot)
    const [job] = state.jobs
    assert.equal(job.lifecycle.state, 'RUNNING')
    interruptedRequeue = retry === 1
    workflows = boot()
    if (interruptedRequeue) assert.equal(job.lifecycle.state, 'RETRY')
    interruptedRequeue = false
    await workflows.tick()
    assert.equal(calls, Math.min(retry + 1, 4))
  }
  const [job] = state.jobs
  assert.equal(job.lifecycle.state, 'FAILED')
  assert.equal(job.lifecycle.reason, 'attempts-exhausted')
  assert.equal(job.lifecycle.attempt, 0)
  assert.deepEqual(lifecycle.history(job.id).slice(-12).map(entry => [entry.from, entry.to]), [
    ...Array.from({ length: 3 }, () => [['RUNNING', 'RETRY'], ['RETRY', 'QUEUED'], ['QUEUED', 'RUNNING']]).flat(),
    ['RUNNING', 'RETRY'], ['RETRY', 'QUEUED'], ['QUEUED', 'FAILED'],
  ])
})

test('shutdown leaves killed local jobs RUNNING for startup to retry or review', async t => {
  const { registerHooks } = await import('node:module')
  const { setImmediate: nextTurn } = await import('node:timers/promises')
  const { dir } = fixture(t)
  const file = dir + '/state.json'
  const createdAt = new Date().toISOString()
  const failures = []
  const outcomes = []
  const agents = ['qwen', 'codex'].map(id => ({
    id, delegation: ['code'],
    code(_payload, { onChild }) {
      const result = Promise.withResolvers()
      onChild({ kill(signal) {
        assert.equal(signal, 'SIGTERM')
        failures.push(id)
        result.resolve({ ok: false, kind: 'failed', error: 'child stopped' })
      } })
      return result.promise
    },
  }))
  const jobs = agents.map(({ id }, index) => ({
    id: 'shutdown-' + id, type: 'code', kind: 'fix', task: 'Fixture task',
    order: [id], tried: [], agent: null, status: 'queued', createdAt,
    readOnly: index === 0, items: [{ status: 'queued' }],
  }))
  fs.writeFileSync(file, JSON.stringify({ jobs }))
  const intervals = []
  const signals = ['SIGTERM', 'SIGINT'].map(signal => [signal, process.listeners(signal)])
  t.after(() => {
    for (const interval of intervals) clearInterval(interval)
    for (const [signal, previous] of signals) {
      for (const listener of process.listeners(signal)) if (!previous.includes(listener)) process.off(signal, listener)
    }
  })
  const schedule = globalThis.setInterval
  t.mock.method(globalThis, 'setInterval', (...args) => {
    const interval = schedule(...args)
    intervals.push(interval)
    return interval
  })
  const fixtureKey = 'shutdownFixture'
  globalThis[fixtureKey] = {
    agents, outcomes,
    createServer: () => ({ listen(path, ready) { fs.writeFileSync(path, ''); ready() }, close() {} }),
    prepare(job, executor, channel, save) {
      (job.ruleDeliveries ??= {})[channel] = { executor }
      save()
      return { block: null }
    },
  }
  const sources = {
    'node:http': 'export const { createServer } = g',
    './agents/index.mjs': 'export const AGENTS = g.agents, LOCAL_MODELS = [], descriptorOf = a => a.descriptor ?? ({ id: a.id, label: a.id, connection: { type: "cli" }, categories: [...new Set([...(a.delegation ?? []), ...(a.capabilities ?? [])])], execution: { mode: "auto" }, tools: [], security: ["sandboxed"], limits: { unit: "tasks", perDay: null, timezone: "UTC" }, slot: a.id }), byId = id => AGENTS.find(a => a.id === id), registerAgent = () => {}',
    './agentState.mjs': 'export const statusOf = () => "ready"',
    './jobMemory.mjs': 'export const memoryPackOf = String, memoryRefsOf = () => []',
    './hubRules.mjs': 'export const createHubRules = () => ({status: () => ({}), prepare: g.prepare, check() {}, canReadProject: () => true, reconcile() {}, outcome(entry, result) { g.outcomes.push([entry, result]) }}), hasRuleFields = () => false; export class RulesBlocked extends Error {}',
    './clients.mjs': 'export const loadClients = () => null, hasScope = () => false',
    './agents/dot.mjs': 'export const createDot = () => null, validProposals = () => true',
    './agents/gpt.mjs': 'export const summaryOf = String, taskPrompt = String',
    './agents/limits.mjs': 'export const holdOver = () => false, limitHold = () => null',
    './agents/connectorGrants.mjs': 'export const WRITE_EFFECTS = []',
    './mailFiles.mjs': 'export const createMailFiles = () => ({}), EMAIL = /@/, attachmentsMatch = () => true, extrasKey = String, recipientsOf = () => [], sentAttachments = () => []',
    './images.mjs': 'export const imagePrompt = String, bannerPrompt = String, DEFAULT_COPY = "", checkCopy = String, copyWords = String, guardCaption = String, guardTheme = String, parseCopy = String',
    './jarvisReview.mjs': 'export const buildReviewInbox = () => [], REVIEW_ROOT = "", validateBridgeCodeBody = () => null; export class ReviewSnapshotError extends Error {}',
  }
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const parent = context.parentURL?.split('/').at(-1)?.split('?')[0]
      return ['server.mjs', 'workflows.mjs'].includes(parent) && Object.hasOwn(sources, specifier)
        ? { url: 'shutdown-fixture:' + specifier, shortCircuit: true } : next(specifier, context)
    },
    load(url, context, next) {
      return url.startsWith('shutdown-fixture:')
        ? { format: 'module', source: 'const g = globalThis.shutdownFixture; ' + sources[url.slice('shutdown-fixture:'.length)], shortCircuit: true }
        : next(url, context)
    },
  })
  t.after(() => { hooks.deregister(); delete globalThis[fixtureKey] })
  for (const [key, value] of Object.entries({
    HUB_DATA: dir, HUB_SOCKET: dir + '/hub.sock', HUB_LEGACY_TOKEN: '0', JARVIS_DOT_TOKEN: '',
  })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }

  await import('../server.mjs?shutdown-test')
  await nextTurn()
  const snapshot = fs.readFileSync(file, 'utf8')
  const snapshotInode = fs.statSync(file).ino
  const journal = createLifecycle(dir)
  const entries = journal.readAll()
  for (const job of JSON.parse(snapshot).jobs) {
    assert.equal(job.lifecycle.state, 'RUNNING')
    assert.ok(job.lease)
    assert.equal(job.attempts, 1)
  }

  const stop = process.listeners('SIGTERM').at(-1)
  const timeout = t.mock.method(globalThis, 'setTimeout', () => {})
  try { stop(); stop() } finally { timeout.mock.restore() }
  await nextTurn()
  assert.deepEqual(failures, ['qwen', 'codex'])
  assert.deepEqual(outcomes, [])
  assert.equal(fs.readFileSync(file, 'utf8'), snapshot)
  assert.equal(fs.statSync(file).ino, snapshotInode)

  assert.deepEqual(journal.readAll(), [
    ...entries, ...jobs.map(job => ({ event: 'shutdown', job: job.id, state: 'RUNNING' })),
  ])

  agents.length = 0
  await import('../server.mjs?shutdown-restart-test')
  const [read, write] = JSON.parse(fs.readFileSync(file, 'utf8')).jobs
  assert.ok(journal.read(read.id).some(entry => entry.from === 'RUNNING' && entry.to === 'RETRY'))
  assert.equal(read.lifecycle.state, 'QUEUED')
  assert.equal(write.lifecycle.state, 'REVIEW')
  assert.equal(write.lifecycle.reason, 'unknown-outcome')
  assert.deepEqual([read.attempts, write.attempts], [1, 1])
})
