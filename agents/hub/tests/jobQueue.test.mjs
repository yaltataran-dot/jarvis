import { test } from 'node:test'
import assert from 'node:assert/strict'
import { queueFields, phaseOf, nextQueued, expireJob, findRequestJob, canRetryTextFailure, textBackup, handOffText, recoverJob } from '../jobQueue.mjs'

const createdAt = '2026-12-08T00:00:00.000Z'
const job = (fields = {}) => ({ ...fields, createdAt, items: [{ status: 'queued' }] })

test('Dot dispatch stays in the queue phase until a claim', () => {
  const dispatched = job({ agent: 'dot', status: 'running', startedAt: createdAt })
  assert.equal(phaseOf(dispatched), 'queued')
  assert.equal(dispatched.status, 'running')
  assert.equal(phaseOf({ ...dispatched, acceptedAt: createdAt }), 'accepted')
  assert.equal(phaseOf({ ...dispatched, agent: 'gpt', acceptedAt: createdAt }), 'running')
})

test('higher priority wins and equal priority keeps FIFO', () => {
  const jobs = [job({ priority: 1 }), job({ priority: 2 }), job({ priority: 2 }), job({ priority: 0 })]
  assert.equal(nextQueued(jobs, () => true), jobs[1])
  assert.equal(nextQueued(jobs, candidate => candidate !== jobs[1]), jobs[2])
})

test('legacy jobs get defaults and an unstarted job expires even when dispatch was attempted', () => {
  const legacy = JSON.parse(JSON.stringify(job({ type: 'text', status: 'running', agent: 'dot', notify: true })))
  const fields = queueFields(legacy)
  assert.deepEqual(fields, { project: 'tech', priority: 1, deadlineAt: '2026-12-08T06:00:00.000Z', attempts: 0 })
  assert.equal(queueFields({ ...legacy, type: 'code' }).deadlineAt, '2026-12-09T00:00:00.000Z')
  Object.assign(legacy, fields)
  assert.equal(expireJob(legacy, '2026-12-08T05:59:59.999Z'), false)
  assert.equal(expireJob({ ...legacy, acceptedAt: createdAt }, fields.deadlineAt), false)
  assert.equal(expireJob(legacy, fields.deadlineAt), true)
  assert.equal(legacy.status, 'failed')
  assert.equal(legacy.note, 'Срок ожидания исполнителя истёк')
  assert.equal(legacy.items[0].status, 'failed')
  assert.equal(legacy.notify, true)
})

test('request keys belong to the authenticated client and survive state serialization', () => {
  const saved = JSON.parse(JSON.stringify([job({ requestClient: 'bridge', requestKey: 'review.1' })]))
  assert.equal(findRequestJob(saved, 'bridge', 'review.1'), saved[0])
  assert.equal(findRequestJob(saved, 'claude', 'review.1'), undefined)
  assert.equal(findRequestJob(saved, 'bridge', undefined), undefined)
})

test('Dot refusal hands the same job and narrow memory to GPT once', () => {
  const text = job({ id: 'same-job', type: 'text', agent: 'dot', task: 'Research task', attempts: 1,
    memoryAudience: 'dot', memoryPack: 'Public context', memoryRefs: ['fact#1'] })
  assert.equal(canRetryTextFailure('transport'), true)
  assert.equal(canRetryTextFailure('timeout'), true)
  assert.equal(canRetryTextFailure('failed'), false)
  assert.equal(textBackup(text), 'gpt')
  handOffText(text, { id: 'gpt', title: 'GPT' }, createdAt, 'Unavailable')
  assert.equal(text.id, 'same-job')
  assert.equal(text.task, 'Research task')
  assert.equal(text.memoryPack, 'Public context')
  assert.equal(text.status, 'queued')
  assert.equal(text.attempts, 1)
  assert.deepEqual(text.tried.map(attempt => attempt.agent), ['dot', 'gpt'])
  assert.equal(textBackup(text), null)
})

test('GPT memory is cleared for Dot and write workflows, code and images cannot switch', () => {
  const text = job({ type: 'text', agent: 'gpt', memoryPack: 'Private context', memoryRefs: ['fact#1'] })
  assert.equal(textBackup(text), 'dot')
  assert.equal(textBackup({ ...text, workflow: {} }), null)
  assert.equal(textBackup({ ...text, parent: 'write-workflow' }), null)
  assert.equal(textBackup({ ...text, type: 'code' }), null)
  assert.equal(textBackup({ ...text, type: 'images' }), null)
  handOffText(text, { id: 'dot', title: 'Dot' }, createdAt, 'Unauthorized')
  assert.equal(text.memoryPack, undefined)
  assert.equal(text.memoryRefs, undefined)
})

test('restart restores a durable answer and retains the receipt, or marks work interrupted', () => {
  const running = job({ type: 'text', agent: 'dot', status: 'running', dotReceipt: 'receipt' })
  recoverJob(running, createdAt, () => 'Report', answer => answer.toUpperCase())
  assert.equal(running.status, 'done')
  assert.equal(running.items[0].text, 'Report')
  assert.equal(running.items[0].summary, 'REPORT')
  assert.equal(running.dotReceipt, 'receipt')
  const missing = job({ type: 'code', status: 'running' })
  recoverJob(missing, createdAt, () => null)
  assert.equal(missing.status, 'interrupted')
})
