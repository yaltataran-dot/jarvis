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
    assert.match(r.content[0].text, /"sayExactlyAndEndTheTurn": "Задание принято и поставлено в очередь\. Чем ещё могу помочь\?"/)
  }
  if (tools.agents_jobs) {
    const r = await tools.agents_jobs.handler({}, {})
    const body = JSON.parse(r.content[0].text.slice(r.content[0].text.indexOf('{')))
    assert.deepEqual([body.active[0].agent, body.active[0].status, body.active[0].done, body.active[0].of], ['Codex', 'running', 1, 10])
  }
  const instr = JSON.stringify(s.instance?.server?._instructions ?? s.instance?._instructions ?? '')
  if (instr.length > 10) {
    assert.match(instr, /Задание принято и поставлено в очередь\. Чем ещё могу помочь\?/)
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

test('research queues a budgeted Dot memory pack and logs it only after successful submission', async () => {
  const calls = []
  const offered = []
  const id = 'j-20261208-abcdef'
  const task = 'Research a public topic'
  const refs = ['knowledge#1']
  const server = agentsServer({ call: async (...args) => {
    calls.push(args)
    return calls.length === 2 ? { ok: false, status: 503, body: {} } : { ok: true, status: 201, body: { id } }
  } }, undefined, { memory: {
    pack(input, executor, budget) {
      assert.equal(executor, 'dot')
      assert.equal(budget, 2000, 'the pack travels apart from the task and has its own limit')
      return input.length < 2000 ? { text: 'Confirmed data', refs } : { text: '', refs: [] }
    },
    offered: (...args) => offered.push(args),
  } })
  const { handler } = server.instance._registeredTools.agent_research
  await handler({ task, research: 'standard' }, {})
  await handler({ task, research: 'standard' }, {})
  const longTask = 'x'.repeat(2000)
  await handler({ task: longTask, research: 'standard' }, {})
  assert.deepEqual(calls[0], ['POST', '/api/jobs', { type: 'text', task, research: 'standard', notify: true, project: 'helpers',
    memoryRefs: refs, memoryPack: 'Confirmed data', requestKey: calls[0][2].requestKey }])
  assert.deepEqual(calls[2], ['POST', '/api/jobs', { type: 'text', task: longTask, research: 'standard', notify: true, project: 'helpers', requestKey: calls[2][2].requestKey }])
  assert.deepEqual(offered, [[id, 'dot', refs]])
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
  assert.deepEqual(calls[0], ['POST', '/api/jobs', { type: 'code', scope: 'jarvis', project: 'jarvis', kind: 'review', readOnly: true, task, notify: true, requestKey: calls[0][2].requestKey }])
  const reply = JSON.parse(result.content[0].text.split('\n').slice(1).join('\n'))
  assert.deepEqual(reply, { jobId, sayExactlyAndEndTheTurn: 'Задание для Codex поставлено в очередь. Отчёт сообщу, когда он будет готов.' })
  const refusal = await handler({ task, kind: 'analyze' }, {})
  assert.deepEqual(calls[1], ['POST', '/api/jobs', { type: 'code', scope: 'jarvis', project: 'jarvis', kind: 'analyze', readOnly: true, task, notify: true, requestKey: calls[1][2].requestKey }])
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

test('job tools reuse request keys for 60 seconds from the first call', async () => {
  const jobs = new Map()
  const offered = []
  let time = 59_999
  let key
  const server = agentsServer({ call: async (method, path, body) => {
    assert.equal(method, 'POST')
    assert.equal(path, '/api/jobs')
    key = body.requestKey
    assert.match(key, /^[A-Za-z0-9._-]{1,100}$/)
    if (!jobs.has(key)) jobs.set(key, { ...body, id: `job-${jobs.size + 1}`, items: [] })
    return { ok: true, body: jobs.get(key) }
  } }, undefined, { now: () => time, memory: {
    pack: () => ({ text: String(time), refs: ['knowledge#1'] }),
    offered: (...args) => offered.push(args),
  } })
  const tools = server.instance._registeredTools
  const requests = [
    [tools.agent_generate_images, { count: 2, scenes: ['a', 'b'] }],
    [tools.agent_codex_review, { task: 'Check the JARVIS project' }],
    [tools.agent_research, { task: 'Check the JARVIS project', research: 'standard' }],
    [tools.agent_ask_gpt, { task: 'Check the JARVIS project' }],
  ]
  const keys = []
  for (const [tool, args] of requests) {
    await tool.handler(args, {})
    keys.push(key)
  }
  assert.equal(new Set(keys).size, requests.length)
  for (const nextTime of [60_000, 119_998]) {
    time = nextTime
    for (const [index, [tool, args]] of requests.entries()) {
      await tool.handler(Object.fromEntries(Object.entries(args).reverse()), {})
      assert.equal(key, keys[index])
    }
  }
  assert.deepEqual(offered, [['job-3', 'dot', ['knowledge#1']], ['job-4', 'gpt', ['knowledge#1']]])
  await tools.agent_generate_images.handler({ count: 2, scenes: ['b', 'a'] }, {})
  assert.notEqual(key, keys[0])
  time = 119_999
  for (const [index, [tool, args]] of requests.entries()) {
    await tool.handler(args, {})
    assert.notEqual(key, keys[index])
  }
  assert.equal(jobs.size, 9)
})

test('a refusal or error retires the request key immediately', async () => {
  const keys = []
  const server = agentsServer({ call: async (method, path, { requestKey }) => {
    keys.push(requestKey)
    if (keys.length === 1) return { ok: false, status: 503 }
    if (keys.length === 2) throw new Error('socket error')
    return { ok: true, body: { id: 'j-20261208-bbbbbb' } }
  } }, undefined, { now: () => 0 })
  const { handler } = server.instance._registeredTools.agent_research
  const args = { task: 'Research after a refusal', research: 'standard' }
  assert.equal((await handler(args, {})).isError, true)
  await assert.rejects(handler(args, {}), /socket error/)
  await handler(args, {})
  await handler(args, {})
  assert.equal(new Set(keys.slice(0, 3)).size, 3)
  assert.equal(keys[3], keys[2])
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

test('agent_plan sends the goal to the hub as a plan with a stable key and never approves anything', async () => {
  const calls = []
  const s = agentsServer({ call: async (m, p, b) => { calls.push([m, p, b]); return { ok: true, status: 201, body: { id: 'p-1' } } } }, { configured: () => ({}) })
  const tools = s.instance?._registeredTools ?? {}
  assert.ok(tools.agent_plan, 'the tool exists')
  const args = { goal: 'Подготовь обзор рисков автоматизации', project: 'tech' }
  const a = await tools.agent_plan.handler(args, {})
  const b = await tools.agent_plan.handler(args, {})
  assert.match(a.content[0].text, /Составляю план/)
  assert.equal(calls[0][1], '/api/plans')
  assert.equal(calls[0][2].project, 'tech')
  assert.equal(calls[0][2].requestKey, calls[1][2].requestKey) // the same words twice = one plan
  assert.ok(calls.every(c => !/approve|voice-decision/.test(c[1])))
  assert.equal(Object.keys(tools).filter(n => /approve|decision/.test(n)).length, 0)
})
