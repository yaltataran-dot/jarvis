import test from 'node:test'
import assert from 'node:assert/strict'
import { projectEvidence, ASKABLE } from '../bridge/projectEvidence.mjs'
import { createDelegationMemory } from '../bridge/delegationMemory.mjs'

test('one project proven by the words is used; the proof is the text, not a default', () => {
  assert.deepEqual(projectEvidence('Сколько стоит километр в тарифе Юг-Трансфер'), { project: 'yug-transfer', evidence: 'text' })
  assert.deepEqual(projectEvidence('Пересобери мост JARVIS и перезапусти хаб'), { project: 'tech', evidence: 'text' })
})

test('both projects in one task, or none, are not guessed: the owner is asked', () => {
  const both = projectEvidence('Проверь код хаба и тарифы для водителей')
  assert.equal(both.ask, true); assert.equal(both.reason, 'both'); assert.deepEqual(both.candidates, [...ASKABLE])
  const none = projectEvidence('Какая погода в Сочи в январе?')
  assert.equal(none.ask, true); assert.equal(none.reason, 'none')
  assert.equal(projectEvidence('').ask, true)
  assert.equal(projectEvidence(undefined).ask, true)
})

test('the owner\'s explicit choice wins over the words; an unknown name is an error, not a default', () => {
  assert.deepEqual(projectEvidence('Проверь код хаба и тарифы', 'yug-transfer'), { project: 'yug-transfer', evidence: 'explicit' })
  assert.deepEqual(projectEvidence('что угодно', 'Юг-Трансфер'), { project: 'yug-transfer', evidence: 'explicit' })
  assert.deepEqual(projectEvidence('что угодно', 'nonsense'), { error: 'bad-project' })
})

test('delegation memory searches only the chosen project and the general helpers memory, never a hidden tech default', () => {
  const searched = []
  const api = { search: (_who, { project }) => { searched.push(project); return { ok: true, items: [] } } }
  const memory = createDelegationMemory({ api, usage: { record() {} }, log() {} })
  memory.pack('любая задача', 'gpt', 2000, { project: 'yug-transfer' })
  assert.deepEqual([...new Set(searched)].sort(), ['helpers', 'yug-transfer'])
  searched.length = 0
  memory.pack('любая задача', 'gpt', 2000, { project: 'helpers' })
  assert.deepEqual([...new Set(searched)], ['helpers'])
})

import { agentsServer } from '../bridge/agentsHub.mjs'
async function tools(memory) {
  const calls = []
  const s = agentsServer({ call: async (m, p, b) => { calls.push([m, p, b]); return { ok: true, status: 201, body: { id: 'j-20261210-aaaaaa', status: 'queued', agent: 'gpt', count: 1, items: [{ status: 'queued' }], queue: null } } } }, null, { memory })
  return { calls, tool: s.instance._registeredTools }
}
const noMemory = { pack: () => ({ text: '', refs: [] }), offered() {} }

test('[REAL] voice tool agent_ask_gpt: unclear project is asked, nothing is handed over', async () => {
  const { calls, tool } = await tools(noMemory)
  const r = await tool.agent_ask_gpt.handler({ task: 'Проверь код хаба и тарифы для водителей' }, {})
  assert.match(r.content[0].text, /needsProject/)
  assert.match(r.content[0].text, /Уточните проект/)
  assert.equal(calls.length, 0)
})

test('[REAL] voice tool agent_ask_gpt: the project from the words, or the owner\'s answer, goes to the hub with the job', async () => {
  let { calls, tool } = await tools(noMemory)
  await tool.agent_ask_gpt.handler({ task: 'Сколько стоит километр в тарифе Юг-Трансфер' }, {})
  assert.equal(calls.at(-1)[2].project, 'yug-transfer')
  ;({ calls, tool } = await tools(noMemory))
  await tool.agent_ask_gpt.handler({ task: 'Проверь код хаба и тарифы для водителей', project: 'tech' }, {})
  assert.equal(calls.at(-1)[2].project, 'tech')
})

test('[REAL] voice tool agent_ask_gpt: no project words at all uses only the general helpers memory, never tech', async () => {
  const seen = []
  const memory = { pack: (_t, _e, _b, opts) => { seen.push(opts.project); return { text: '', refs: [] } }, offered() {} }
  const { calls, tool } = await tools(memory)
  await tool.agent_ask_gpt.handler({ task: 'Какая погода в Сочи в январе?' }, {})
  assert.deepEqual([...new Set(seen)], ['helpers'])
  assert.equal(calls.at(-1)[2].project, 'helpers')
})

test('weak words and word parts never prove a project (the Russian false-positive cases)', () => {
  for (const task of ['Проверь, открыт ли мост по пути в аэропорт', 'Собери заказ для офиса', 'Подготовь сводку о протесте',
    'Проверь ошибку на сервере', 'Расскажи про клиентов банка']) assert.equal(projectEvidence(task).reason, 'none', task)
  assert.equal(projectEvidence('Подготовь сводку по тарифам Юг\u2011Трансфера').project, 'yug-transfer')
  assert.equal(projectEvidence('Подготовь сводку по тарифам Юг-Трансфера').project, 'yug-transfer')
})

test('a project word inside quoted or attached material is the model\'s task text, so unclear mixes still ask', () => {
  assert.equal(projectEvidence('Перескажи письмо: «водитель Юг-Трансфера опоздал». Проверь хаб JARVIS').reason, 'both')
})

test('regex work is bounded: a long run of a prefix does not stall, Unicode hyphens are recognised', () => {
  const t0 = Date.now()
  projectEvidence('южн'.repeat(20000))
  assert.ok(Date.now() - t0 < 500)
  assert.equal(projectEvidence('Тарифы Юг–Трансфера и Юг−Трансфер').project, 'yug-transfer')
})

test('[REAL] agent_research always sends its project, with or without memory', async () => {
  const { calls, tool } = await tools(noMemory)
  await tool.agent_research.handler({ task: 'Найди публичные отзывы о сервисах такси', research: 'standard' }, {})
  assert.equal(calls.at(-1)[2].project, 'helpers')
})
