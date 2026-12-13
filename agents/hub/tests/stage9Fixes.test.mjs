import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { CANDIDATE, enqueue, fingerprintOf, rememberSubmitted } from '../candidates.mjs'

const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
function section(start, end) {
  const offset = source.indexOf(start)
  const stop = source.indexOf(end, offset)
  assert.ok(offset >= 0 && stop > offset)
  return source.slice(offset, stop)
}

function handler(id, scopes, overrides = {}) {
  return runInNewContext(
    section('async function handleGraphRequest', 'async function handlePlanRequest') +
    section('const server = createServer', 'rmSync(SOCKET, { force: true })') + '\nserver',
    {
      URL, Buffer, createHash, createServer: dispatch => dispatch, shuttingDown: false, dot: null,
      send: (res, code, body) => Object.assign(res, { code, body }),
      clientOf: () => ({ id, scopes: new Set(scopes) }),
      hasScope: (caller, scope) => caller.scopes.has(scope),
      hasRuleFields: () => false, hasGraphFields: () => false,
      state: { jobs: [] }, findRequestJob: (jobs, client, key) =>
        jobs.find(job => job.requestClient === client && job.requestKey === key),
      canReadJobProject: () => true, publicJob: job => job,
      ...overrides,
    },
  )
}

async function post(dispatch, url, body, duringBody) {
  const response = {}
  await dispatch({
    method: 'POST', url, headers: { 'x-jarvis-key': 'test-key' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body))
      duringBody?.()
    },
  }, response)
  return response
}

test('gateway research uses Dot only and cannot hand off to GPT', async () => {
  const agents = [{ id: 'gpt' }]
  const dispatch = handler('chatgpt-gateway', new Set(['jobs:research']), {
    publicForDot: () => true, now: () => new Date().toISOString(),
    workflowInventory: async () => agents,
    selectTool: entries => entries.map(agent => ({ agent })),
    byId: id => agents.find(agent => agent.id === id),
    createTextJob: (agent, { by }) => ({ job: { agent: agent.id, by } }),
  })
  const research = { type: 'text', task: 'Compare public research methods', research: 'deep' }
  assert.equal((await post(dispatch, '/api/jobs', research)).code, 503)
  agents.push({ id: 'dot', callbackJobs: true })
  const accepted = await post(dispatch, '/api/jobs', research)
  assert.equal(accepted.code, 201)
  assert.equal(accepted.body.agent, 'dot')

  const availableTextBackup = runInNewContext(
    section('async function availableTextBackup', 'function failDotBackup') + '\navailableTextBackup',
    { textBackup: () => assert.fail('gateway research must not look up a fallback') },
  )
  assert.equal(await availableTextBackup({ by: 'chatgpt-gateway', agent: 'dot' }), null)
})

test('graph creation requires jobs:code for explicit Codex and Qwen executors', async () => {
  const scopes = new Set(['graphs:create'])
  let creates = 0
  const dispatch = handler('claude', scopes, {
    graphs: { create: () => { creates++; return { code: 201 } } },
  })
  for (const [executor, kind] of [['codex', 'code'], ['qwen', 'fix'], ['codex', 'test'], ['qwen', 'review'], ['codex', 'docs']]) {
    const body = { project: 'tech', requestKey: 'key', nodes: [{ executor, kind }] }
    assert.equal((await post(dispatch, '/api/graphs', body)).code, 403)
  }
  assert.equal(creates, 0)
  scopes.add('jobs:code')
  assert.equal((await post(dispatch, '/api/graphs', { nodes: [{ executor: 'qwen', kind: 'review' }] })).code, 201)
  assert.equal(creates, 1)
})

test('ChatGPT shortcut reauthorizes replay of a code job after reading the body', async () => {
  const scopes = new Set(['jobs:create', 'jobs:code'])
  const job = { type: 'code', requestKey: 'old', requestClient: 'claude' }
  const dispatch = handler('claude', scopes, { state: { jobs: [job] } })
  const body = { agent: 'chatgpt', type: 'text', requestKey: 'old' }
  assert.equal((await post(dispatch, '/api/jobs', body)).body, job)
  assert.equal((await post(dispatch, '/api/jobs', body, () => scopes.delete('jobs:code'))).code, 403)
})

test('graph child cancellation checks graphs:control again after reading the body', async () => {
  const scopes = new Set(['jobs:cancel', 'graphs:control'])
  const id = 'j-20261211-123abc'
  const job = { id, graph: { id: 'g-123' }, by: 'claude' }
  let cancels = 0
  const dispatch = handler('claude', scopes, {
    state: { jobs: [job] }, now: () => '', setState() {}, refreshInboxJob: () => false,
    cancelQueuedJob: () => { cancels++ },
  })
  const url = '/api/jobs/' + id + '/cancel'
  assert.equal((await post(dispatch, url, {}, () => scopes.delete('graphs:control'))).code, 403)
  assert.equal(cancels, 0)
  scopes.add('graphs:control')
  assert.equal((await post(dispatch, url, {})).code, 200)
  assert.equal(cancels, 1)
})

test('snapshot sync failure before rename preserves the previous snapshot and a later failure keeps staged work', () => {
  const state = { jobs: [{ id: 'new' }] }
  for (const failAt of [1, 2]) {
    let calls = 0
    let stagedWork = true
    let published = JSON.stringify({ jobs: [] })
    let temp
    const save = runInNewContext(section('const save =', 'function syncDirectory') + '\nsave', {
      state, STATE_FILE: 'state.json', DATA: 'data', process: { pid: 1 }, shuttingDown: false,
      writeFileSync: (_file, content) => { temp = content },
      renameSync: () => { published = temp },
      syncDirectory: () => {
        if (++calls === failAt) throw new Error('injected sync failure')
      },
      log() {},
    })
    // Model the staging rollback when save reports failure.
    try { save() } catch { stagedWork = false }
    const jobsOnRestart = JSON.parse(published).jobs
    assert.deepEqual(jobsOnRestart, failAt === 1 ? [] : state.jobs)
    assert.equal(stagedWork, failAt === 2)
  }
})

test('a full outbox refuses new entries and reports its unhandled count', () => {
  const outbox = Array.from({ length: CANDIDATE.outbox }, (_, index) => ({
    project: 'tech', text: String(index), fingerprint: fingerprintOf(index), status: 'new',
  }))
  const before = outbox.slice()
  const draft = { project: 'tech', text: 'Verified result', fingerprint: fingerprintOf('Verified result') }
  assert.deepEqual(enqueue(outbox, draft), { added: false, reason: 'outbox-full', count: 200 })
  assert.deepEqual(outbox, before)
})

test('submitted hashes prevent exact duplicates after eviction and retain the newest 2000', () => {
  const text = 'Verified result'
  const draft = { project: 'tech', text, fingerprint: fingerprintOf(text) }
  const outbox = Array.from({ length: CANDIDATE.outbox }, (_, index) => ({
    project: 'tech', text: String(index), fingerprint: fingerprintOf(index), status: 'new',
  }))
  outbox[0] = { ...draft, status: 'submitted' }
  const hashes = Array.from({ length: CANDIDATE.submitted }, (_, index) => fingerprintOf(index))
  const submitted = rememberSubmitted(hashes, draft.fingerprint)
  assert.equal(submitted.length, 2000)
  assert.equal(submitted[0], hashes[1])
  assert.equal(submitted.at(-1), draft.fingerprint)
  const replacement = { ...draft, text: 'Fresh result', fingerprint: fingerprintOf('Fresh result') }
  assert.equal(enqueue(outbox, replacement, { submitted }).added, true)
  assert.ok(outbox.every(item => item.fingerprint !== draft.fingerprint))
  const restarted = JSON.parse(JSON.stringify({ outbox, submitted }))
  assert.deepEqual(enqueue(restarted.outbox, draft, restarted), { added: false, duplicateOf: 'submitted', exact: true })
})
