import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agentsServer, jobBrief, jobRequest } from '../bridge/agentsHub.mjs'

test('Instagram by default: without a word about it the job goes to the queue; only forInstagram: false keeps it in the hub', () => {
  assert.deepEqual(jobRequest({ count: 2, theme: 'идея', forInstagram: true, scenes: ['a', 'b'], caption: 'Подпись' }), { agent: 'codex', type: 'images', count: 2, theme: 'идея', notify: true, target: 'instagram-photo', caption: 'Подпись', scenes: ['a', 'b'] })
  // «давай три фотографии тематические»: nothing said about Instagram — still the queue
  assert.deepEqual(jobRequest({ count: 3, scenes: ['a'] }), { agent: 'codex', type: 'images', count: 3, theme: '', notify: true, target: 'instagram-photo', scenes: ['a'] })
  // the owner said «не для Инстаграма»: the hub only, and no caption is sent; still told by voice when over
  assert.deepEqual(jobRequest({ count: 1, forInstagram: false, caption: 'x' }), { agent: 'codex', type: 'images', count: 1, theme: '', notify: true })
})

test('the brief says how many were made and how many the queue took, refused or still takes', () => {
  const job = {
    id: 'j-20261201-abcdef', agent: 'codex', status: 'partial', theme: 't', count: 3, note: null, timedOut: false,
    queue: { target: 'instagram-photo', added: 1, duplicate: 1, failed: 0, skipped: 0, pending: 0 },
    items: [
      { n: 1, status: 'done', seconds: 30, queue: { state: 'added', queueId: 'a'.repeat(32) } },
      { n: 2, status: 'done', seconds: 31, queue: { state: 'duplicate', error: null } },
      { n: 3, status: 'failed', error: 'Codex завершился с кодом 1.' },
    ],
  }
  const b = jobBrief(job)
  assert.equal(b.done, 2)
  assert.equal(b.failed, 1)
  assert.deepEqual(b.instagramQueue, { added: 1, alreadyInQueue: 1, refused: 0, stillBeingAdded: 0, errors: [] })
  assert.equal(jobBrief({ ...job, queue: null }).instagramQueue, undefined)
})

test('the brand reference: the brief says whether it went to Codex; the model is told it is attached by the hub and never to refuse', async () => {
  const base = { id: 'j-20261201-abcdef', agent: 'codex', status: 'done', theme: '', count: 1, items: [{ n: 1, status: 'done' }], queue: null }
  assert.equal(jobBrief({ ...base, reference: { sha256: 'a'.repeat(64) } }).usedBrandReference, true)
  assert.equal(jobBrief(base).usedBrandReference, false)
  const calls = []
  const s = agentsServer({ call: async (m, p) => { calls.push([m, p]); return { ok: true, status: 200, body: { reference: { sha256: 'b'.repeat(64), type: 'image/png', bytes: 10, at: 'x' } } } } })
  const tools = s.instance?._registeredTools ?? {}
  if (tools.agents_reference) {
    const r = await tools.agents_reference.handler({}, {})
    assert.match(r.content[0].text, /"loaded": true/)
    assert.deepEqual(calls.at(-1), ['GET', '/api/reference'])
  }
  const instr = JSON.stringify(s.instance?.server?._instructions ?? s.instance?._instructions ?? '')
  if (instr.length > 10) {
    assert.match(instr, /NEVER refuse/)
    assert.match(instr, /ATTACHES THAT IMAGE FILE ITSELF/)
  }
})

test('the dispatcher: told not to wait, the fixed reply, the status tool lists active jobs', async () => {
  const s = agentsServer({
    call: async (m, p) =>
      p.startsWith('/api/jobs?active=1')
        ? { ok: true, status: 200, body: { jobs: [{ id: 'j-20261201-cccccc', agent: 'codex', type: 'images', count: 10, target: 'instagram-photo', theme: 'серия', status: 'running', createdAt: 'a', startedAt: 'b', items: [{ status: 'done' }, { status: 'running' }], queue: { added: 1, pending: 0 } }] } }
        : { ok: true, status: 200, body: { jobs: [] } },
  })
  const tools = s.instance?._registeredTools ?? {}
  if (tools.agent_generate_images) {
    const g = agentsServer({ call: async () => ({ ok: true, status: 201, body: { id: 'j-20261201-dddddd', agent: 'codex', status: 'queued', count: 1, items: [{ status: 'queued' }], queue: null } }) })
    const r = await g.instance._registeredTools.agent_generate_images.handler({ count: 1 }, {})
    assert.match(r.content[0].text, /"sayExactlyAndEndTheTurn": "Задание передано агенту и находится в обработке\. Чем ещё могу помочь\?"/)
  }
  if (tools.agents_jobs) {
    const r = await tools.agents_jobs.handler({}, {})
    const body = JSON.parse(r.content[0].text.slice(r.content[0].text.indexOf('{')))
    assert.deepEqual([body.active[0].agent, body.active[0].status, body.active[0].done, body.active[0].of], ['Codex', 'running', 1, 10])
  }
  const instr = JSON.stringify(s.instance?.server?._instructions ?? s.instance?._instructions ?? '')
  if (instr.length > 10) {
    assert.match(instr, /Задание передано агенту и находится в обработке\. Чем ещё могу помочь\?/)
    assert.match(instr, /DO NOT WAIT/)
  }
})

test('the tools: no tool publishes, switches or schedules anything', () => {
  const s = agentsServer({ call: async () => ({ ok: false, status: 0, error: 'unavailable' }) })
  const names = Object.keys(s.instance?._registeredTools ?? {})
  if (names.length) {
    assert.ok(names.includes('agent_generate_images'))
    for (const n of names) assert.doesNotMatch(n, /publish|enable|schedule|autoqueue/i)
  }
})

test('Codex reviews are always read-only JARVIS jobs and report unavailability on 503', async () => {
  const calls = []
  const jobId = 'j-20261207-abcdef'
  const error = 'Нет доступного помощника для проверки. Задачу выполняет Claude.'
  const server = agentsServer({ call: async (...args) => {
    calls.push(args)
    return calls.length === 1 ? { ok: true, status: 201, body: { id: jobId } } : { ok: false, status: 503, body: { error } }
  } })
  const { handler } = server.instance._registeredTools.agent_codex_review
  const task = 'Проверь состояние проекта JARVIS.'
  const result = await handler({ task, readOnly: false, scope: 'other' }, {})
  assert.deepEqual(calls[0], ['POST', '/api/jobs', { type: 'code', scope: 'jarvis', kind: 'review', readOnly: true, task, notify: true }])
  const reply = JSON.parse(result.content[0].text.split('\n').slice(1).join('\n'))
  assert.deepEqual(reply, { jobId, sayExactlyAndEndTheTurn: 'Задание передано Codex и находится в обработке. Отчёт сообщу, когда он будет готов.' })
  const refusal = await handler({ task, kind: 'analyze' }, {})
  assert.deepEqual(calls[1], ['POST', '/api/jobs', { type: 'code', scope: 'jarvis', kind: 'analyze', readOnly: true, task, notify: true }])
  assert.deepEqual(refusal, { isError: true, content: [{ type: 'text', text: 'Codex сейчас недоступен (лимит, нет входа или дневной предел): проверка не поставлена. Повторите позже.' }] })
})

test('Codex review relays other hub refusals without the Claude fallback', async () => {
  const error = 'Проверка отклонена.'
  for (const suffix of ['', ' Задачу выполняет Claude.', ' задачу выполняет Claude']) {
    const server = agentsServer({ call: async () => ({ ok: false, status: 400, body: { error: error + suffix } }) })
    const { handler } = server.instance._registeredTools.agent_codex_review
    const refusal = await handler({ task: 'Проверь состояние проекта JARVIS.' }, {})
    assert.deepEqual(refusal, { isError: true, content: [{ type: 'text', text: error }] })
  }
})

test('code review reports do not require picture items', () => {
  const answer = 'Найдена одна ошибка.'
  const brief = jobBrief({ type: 'code', doneBy: 'codex', status: 'done', kind: 'review', readOnly: true, answer })
  assert.equal(brief.agent, 'Codex')
  assert.equal(brief.summary, answer)
  assert.ok(!('answer' in brief))
})

test('agent_job_status returns a saved code document and summary without the answer', async () => {
  const id = 'j-20261207-abcdef'
  const job = { id, type: 'code', status: 'done', answer: 'Кратко: Найдена ошибка.\n\nПолный отчёт.' }
  const name = `otchet-codex-2026-12-07-${id}.md`
  const server = agentsServer({ call: async () => ({ ok: true, body: job }) }, null, {
    saveReport: (full) => {
      assert.equal(full, job)
      return { name }
    },
  })
  const response = await server.instance._registeredTools.agent_job_status.handler({ jobId: id })
  const raw = response.content[0].text
  const result = JSON.parse(raw.slice(raw.indexOf("{")))
  assert.equal(result.summary, 'Найдена ошибка.')
  assert.equal(result.document, name)
  assert.ok(!('answer' in result))
})
