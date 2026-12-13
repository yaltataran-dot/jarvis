import test from 'node:test'
import assert from 'node:assert/strict'
import { primaryMode, queuePrimary } from '../bridge/gptPrimary.mjs'

const input = { owner: true, id: 'synthetic-turn', rules: { mode: 'required' }, text: 'Объясни граф JARVIS' }

test('temporary primary is opt-in and refuses ambiguous projects or missing authorization', async () => {
  assert.equal(primaryMode(), 'claude')
  assert.equal(primaryMode('gpt'), 'gpt')
  assert.throws(() => primaryMode('unknown'))
  const hub = { call: () => assert.fail('unexpected submission') }
  for (const change of [{ owner: false }, { id: null }, { rules: { mode: 'off' } },
    { rules: { mode: 'required', error: true } }, { text: 'JARVIS Юг-Трансфер' }])
    await queuePrimary({ ...input, hub, ...change })
})

test('GPT uses one read-only submission, scoped memory and a stable retry key', async () => {
  const jobs = []
  const hub = { call: async (method, path, body) => {
    assert.equal(method, 'POST')
    assert.equal(path, '/api/jobs/gpt-primary')
    jobs.push(body)
    return { ok: false, status: 503 }
  } }
  const memory = { pack: (text, agent, max, { project }) => {
    assert.deepEqual([text, agent, max, project], [input.text, 'gpt', 2000, 'tech'])
    return { refs: ['skill#1'], text: 'fixture' }
  } }
  await queuePrimary({ ...input, hub, memory })
  assert.equal(jobs.length, 1)
  await queuePrimary({ ...input, hub, memory })
  assert.deepEqual(jobs[0], jobs[1])
  assert.match(jobs[0].requestKey, /^primary\.[a-f0-9]{64}$/)
  assert.equal(jobs[0].agent, 'gpt')
  assert.equal(jobs[0].type, 'text')
  assert.equal(jobs[0].memoryPack, 'fixture')
})
