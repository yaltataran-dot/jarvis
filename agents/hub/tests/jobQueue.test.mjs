import { test } from 'node:test'
import assert from 'node:assert/strict'
import { queueFields, phaseOf, nextQueued, expireJob as expireJobWithState, refreshInboxJob as refreshInboxJobWithState, findRequestJob, canRetryTextFailure, publicForDot, dotAccessNote, startDeadline, textBackup, handOffText as handOffTextWithState, recoverJob as recoverJobWithState } from '../jobQueue.mjs'

const legacyFixtureState = (job, status) => {
  job.status = status
  return true
}
const expireJob = (job, at) => expireJobWithState(job, at, legacyFixtureState)
const refreshInboxJob = (job, at) => refreshInboxJobWithState(job, at, legacyFixtureState)
const handOffText = (job, agent, at, kind, reason) => handOffTextWithState(job, agent, at, kind, reason, legacyFixtureState)
const recoverJob = (job, at, read, summarize, findAgent) => recoverJobWithState(job, at, read, summarize, findAgent, legacyFixtureState)

const createdAt = '2026-12-08T00:00:00.000Z'
const agents = { dot: { id: 'dot', title: 'Dot' }, gpt: { id: 'gpt', title: 'GPT' } }
const restart = candidate => recoverJob(candidate, createdAt, () => null, undefined, id => agents[id])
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
  const identity = { id: 'same-job', requestKey: 'review.1', requestClient: 'bridge', project: 'tech',
    priority: 2, deadlineAt: createdAt, notify: true, announcedAt: createdAt }
  const text = job({ ...identity, type: 'text', agent: 'dot', task: 'Research task', attempts: 1, acceptedAt: createdAt,
    memoryAudience: 'dot', memoryPack: 'Public context', memoryRefs: ['fact#1'] })
  assert.equal(canRetryTextFailure('transport'), true)
  assert.equal(canRetryTextFailure('timeout'), true)
  assert.equal(canRetryTextFailure('failed'), false)
  assert.equal(textBackup(text), 'gpt')
  assert.equal(handOffText(text, agents.gpt, createdAt, 'down', 'Unavailable'), true)
  for (const [field, value] of Object.entries(identity)) assert.equal(text[field], value)
  assert.equal(startDeadline(text), Infinity)
  assert.equal(text.task, 'Research task')
  assert.equal(text.memoryPack, 'Public context')
  assert.equal(text.status, 'queued')
  assert.equal(text.attempts, 1)
  assert.deepEqual(text.tried, [
    { agent: 'dot', at: createdAt, kind: 'down', error: 'Unavailable', acceptedAt: createdAt },
    { agent: 'gpt', at: createdAt },
  ])
  assert.equal(textBackup(text), null)
})

test('GPT memory is cleared for Dot and write workflows, code and images cannot switch', () => {
  const text = job({ type: 'text', agent: 'gpt', task: 'Research task', memoryAudience: 'dot', memoryPack: 'Private context', memoryRefs: ['fact#1'] })
  assert.equal(textBackup(text), 'dot')
  assert.equal(textBackup({ ...text, workflow: {} }), null)
  assert.equal(textBackup({ ...text, parent: 'write-workflow' }), null)
  assert.equal(textBackup({ ...text, type: 'code' }), null)
  assert.equal(textBackup({ ...text, type: 'images' }), null)
  handOffText(text, agents.dot, createdAt, 'unauthorized', 'Unauthorized')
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

test('Dot fallback screens personal apps and sensitive data in the task text', () => {
  for (const task of [
    'Проверь мою почту', 'Найди письмо', 'Посмотри Gmail', 'Открой календарь', 'Загляни на диск',
    'Look in Google Drive', 'Прочитай документ', 'Открой таблицу', 'Данные из Метрики',
    'Оцени посещаемость', 'Статистика по сайту', 'Мои заявки', 'Наши клиенты', 'Review our notes',
    'Номер +7 (999) 555-42-10', 'owner@example.org', 'Номер А123ВС 77', 'AB 123 CDE',
    '43 09 №123456', 'Паспорт заявителя', 'Проверь баланс', 'USD 500', 'Сумма 10 000 ₽',
    'Читай /home/owner/file', 'Read C:\\work\\report', 'See service.corp', 'Connect to 10.1.1.4',
    'Пароль для доступа', 'API_KEY=abcd', 'Bearer abc', 'Look in Ｇｍａｉｌ', 'Look in gm\u200bail',
    null, {}, '',
  ]) {
    assert.equal(publicForDot(task), false, String(task))
    const privateJob = job({ type: 'text', agent: 'gpt', task })
    assert.equal(textBackup(privateJob), null)
    assert.equal(handOffText(privateJob, agents.dot, createdAt, 'down', 'Unavailable'), false)
    assert.equal(privateJob.agent, 'gpt')
  }
  assert.equal(publicForDot('Сравни виды солнечных панелей для школ.'), true)
  assert.equal(publicForDot('Summarize public research published in 2025.'), true)
})

test('restart requeues unclaimed Dot and switches accepted read-only text only once', () => {
  const waiting = job({ type: 'text', agent: 'dot', status: 'running', startedAt: createdAt, attempts: 1 })
  restart(waiting)
  assert.equal(waiting.status, 'queued')
  assert.equal(waiting.agent, 'dot')
  assert.equal(waiting.startedAt, null)
  assert.equal(waiting.resumeDot, true)
  assert.equal(waiting.items[0].status, 'queued')
  assert.equal(waiting.attempts, 1)
  assert.equal(waiting.tried, undefined)

  const accepted = JSON.parse(JSON.stringify(job({ type: 'text', agent: 'gpt', status: 'running',
    task: 'Research task', acceptedAt: createdAt, memoryPack: 'Private context', memoryRefs: ['skill#1'],
    backupMemoryPack: 'Public context', backupMemoryRefs: ['skill#2'] })))
  restart(accepted)
  assert.equal(accepted.agent, 'dot')
  assert.equal(accepted.status, 'queued')
  assert.equal(accepted.memoryPack, 'Public context')
  assert.deepEqual(accepted.memoryRefs, ['skill#2'])
  assert.deepEqual(accepted.tried.map(({ agent, kind }) => [agent, kind]), [['gpt', 'interrupted'], ['dot', undefined]])
  Object.assign(accepted, { status: 'running', acceptedAt: createdAt })
  restart(accepted)
  assert.equal(accepted.status, 'interrupted')
  assert.equal(accepted.agent, 'dot')
  assert.equal(accepted.tried.length, 2)

  const research = job({ type: 'text', agent: 'dot', status: 'running', acceptedAt: createdAt,
    parent: 'workflow', readOnlyResearch: true, memoryPack: 'Public context' })
  restart(research)
  assert.equal(research.agent, 'gpt')
  assert.equal(research.status, 'queued')
  assert.equal(research.memoryPack, 'Public context')
})

test('restart never transfers private GPT text, write children, code, images, or workflow jobs', () => {
  const running = fields => job({ type: 'text', agent: 'gpt', status: 'running', acceptedAt: createdAt, ...fields })
  const sensitive = running({ task: 'Проверь мою почту' })
  restart(sensitive)
  assert.equal(sensitive.status, 'interrupted')
  assert.equal(sensitive.note, dotAccessNote)
  assert.equal(sensitive.agent, 'gpt')
  for (const fields of [{ parent: 'write-workflow' }, { type: 'code' }, { type: 'images' }, { acceptedAt: null }]) {
    const candidate = running({ task: 'Research task', ...fields })
    restart(candidate)
    assert.equal(candidate.status, 'interrupted')
    assert.equal(candidate.tried, undefined)
  }
  const workflow = running({ workflow: { dispatched: true } })
  restart(workflow)
  assert.equal(workflow.status, 'running')
  assert.equal(workflow.workflow.dispatched, true)
})

test('ChatGPT claims survive recovery and time out without extending the queue deadline', () => {
  const claimed = job({ type: 'text', agent: 'chatgpt', status: 'running', inboxClaim: 'first',
    acceptedAt: createdAt, startedAt: createdAt })
  claimed.items[0].status = 'running'
  Object.assign(claimed, queueFields(claimed))
  assert.equal(claimed.deadlineAt, '2026-12-09T00:00:00.000Z')
  recoverJob(claimed, createdAt, () => assert.fail('Inbox recovery must not read an uncommitted answer'))
  assert.equal(phaseOf(claimed), 'accepted')
  assert.equal(textBackup(claimed), null)
  assert.equal(refreshInboxJob(claimed, '2026-12-08T00:59:59.999Z'), false)
  assert.equal(refreshInboxJob(claimed, '2026-12-08T01:00:00.000Z'), true)
  assert.equal(claimed.inboxClaim, undefined)
  assert.equal(phaseOf(claimed), 'queued')
  assert.equal(refreshInboxJob(claimed, claimed.deadlineAt), true)
  assert.equal(claimed.status, 'failed')

  const late = job({ type: 'text', agent: 'chatgpt', status: 'running', acceptedAt: '2026-12-08T23:59:00.000Z',
    deadlineAt: claimed.deadlineAt })
  assert.equal(refreshInboxJob(late, late.deadlineAt), false)
  assert.equal(refreshInboxJob(late, '2026-12-09T00:59:00.000Z'), true)
  assert.equal(late.status, 'failed')
})

test('private GPT turns stay on GPT after failure and recovery', () => {
  const turn = job({ type: 'text', task: 'Public example', agent: 'gpt', gptOnly: true,
    status: 'running', acceptedAt: createdAt })
  assert.equal(textBackup(turn), null)
  restart(turn)
  assert.equal(turn.agent, 'gpt')
})
