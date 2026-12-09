import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DB, openKnowledge } from '../bridge/knowledge.mjs'
import { createMemory } from '../bridge/memory.mjs'
import { createMemoryApi, DEFAULT_PRINCIPALS } from '../bridge/memoryApi.mjs'

const project = 'yug-transfer'
const owner = DEFAULT_PRINCIPALS.find(({ role }) => role === 'owner')

function fixture(t) {
  const kb = openKnowledge({ dir: ':memory:' })
  t.after(() => kb.close())
  const mem = createMemory(kb)
  const api = createMemoryApi({ kb, mem })
  const add = (answer, fields = {}) => kb.add({ project, answer, provenance: 'user-explicit', ...fields })
  return { kb, mem, api, add }
}

test('Dot can read confirmed transfer knowledge and shared tariffs in a transfer search', (t) => {
  const { kb, mem, api, add } = fixture(t)
  const services = add('Трансфер из аэропорта по предварительному заказу')
  const tariff = add('Трансфер стоит 3500 рублей', { project: 'shared', topic: 'цены' })
  const geography = add('Трансфер доступен в Анапе и Геленджике')
  const seo = add('Трансфер — ключевое слово для SEO страницы услуг')
  add('Трансфер — личное предпочтение пользователя', { project: 'shared', topic: 'личное' })
  add('Трансфер — неподтверждённая цена', { project: 'shared', topic: 'цены', provenance: 'extracted' })
  add('Трансфер — неподтверждённая услуга', { provenance: 'extracted' })
  add('Трансфер — протокол JARVIS', { project: 'jarvis' })
  const archived = add('Трансфер — закрытое направление', { project: 'shared', topic: 'цены' })
  kb.retire(archived.id, 'retired')
  add('Трансфер — просроченный тариф', { project: 'shared', topic: 'цены', expiresAt: '2020-01-01T00:00:00Z' })
  add('Трансфер — старый текст', { question: 'Текст страницы' })
  const replacement = add('Трансфер — новый текст', { question: 'Текст страницы' })
  const lesson = mem.lessons.record({ project, problem: 'Трансфер не показан' })
  mem.lessons.setFix(lesson.id, 'Обновить страницу', { provenance: 'user-confirmed', verification: 'Страница проверена' })

  const search = (who, scope) => api.search(who, { project: scope, text: 'трансфер', limit: 10 })
  const expected = [services, tariff, geography, seo, replacement].map(({ id }) => id)
  for (const who of ['dot', { id: 'hub', actFor: 'dot' }]) {
    const found = search(who, project)
    assert.equal(found.ok, true)
    assert.deepEqual(found.items.map(({ target, id }) => [target, id]).sort((a, b) => a[1] - b[1]),
      expected.map((id) => ['knowledge', id]))
  }
  assert.equal(search('dot', 'jarvis').code, 'no-read')
  assert.equal(search('dot', 'shared').code, 'no-read')
  assert.deepEqual(search('dot', 'tech').items, [])
  assert.ok(search('codex', project).items.some(({ target }) => target === 'lesson'))
  assert.ok(!search('codex', project).items.some(({ project }) => project === 'shared'))
})

test('Dot withholds private records and audits their references', (t) => {
  const { kb, api, add } = fixture(t)
  const privateText = [
    '+7 (999) 123-45-67', 'person@example.org', 'А123ВС 77', 'ПАСПОРТА', 'водительского удостоверения',
    'ВЫРУЧКОЙ', 'прибыли', 'маржинальность', 'себестоимости', 'зарплатой', 'долгов',
    'расчётного счёта', 'ИНН', 'банковскими картами', 'комиссия водителя', 'расчёты с водителями',
    'REVENUES', 'profits', 'margins', 'cost of goods sold', 'salaries', 'debts',
    'checking accounts', 'taxpayer identification number', 'credit cards', 'driver settlements',
    "DRIVER'S LICENSE", 'password=example-value',
  ]
  for (const [index, value] of privateText.entries()) {
    // Simulate records already in storage, including secrets that current writes reject.
    const record = add('Проверочный маркер', { question: `Проверка ${index}` })
    kb[DB].prepare('UPDATE knowledge SET evidence = ? WHERE id = ?').run(value, record.id)
    const result = api.search('dot', { project, text: `Проверка ${index}` })
    assert.deepEqual(result, { ok: true, outcome: 'ok', items: [], withheld: 1 }, value)
    const { detail } = kb[DB].prepare('SELECT detail FROM memory_audit ORDER BY id DESC LIMIT 1').get()
    assert.deepEqual(JSON.parse(detail), { returned: [], withheld: [['knowledge', record.id]] })
  }
})

test('Dot redacts server paths across knowledge and skill fields', (t) => {
  const { kb, mem, api, add } = fixture(t)
  const record = add('Transfer notes in /srv/build/notes', {
    topic: 'Directory /var/build', source: '/home/build/source',
  })
  kb[DB].prepare('UPDATE knowledge SET evidence = ? WHERE id = ?').run('File /home/user/file', record.id)
  const { items: [found] } = api.search('dot', { project, text: 'Transfer notes' })
  assert.deepEqual([found.answer, found.topic, found.source, found.evidence], [
    'Transfer notes in ‹путь сервера›', 'Directory ‹путь сервера›', '‹путь сервера›', 'File ‹путь сервера›',
  ])
  const skill = mem.skills.add({ project: 'tech', name: 'Deployment', appliesWhen: 'Deploying an update', steps: ['Read /etc/build/config'],
    provenance: 'user-confirmed' })
  kb[DB].prepare('UPDATE skills SET evidence = ? WHERE id = ?').run('person@example.org', skill.id)
  const search = (who) => api.search(who, { project: 'tech', text: 'Deployment' })
  assert.equal(search('dot').withheld, 1)
  kb[DB].prepare('UPDATE skills SET evidence = ? WHERE id = ?').run('', skill.id)
  assert.deepEqual(search('dot').items[0].steps, ['Read ‹путь сервера›'])
  assert.deepEqual(search('codex').items[0].steps, ['Read /etc/build/config'])
})

test('Dot can propose a transfer rule but cannot replace or confirm the existing rule', (t) => {
  const { api, add } = fixture(t)
  const question = 'Когда подтверждать трансфер'
  const rule = add('Подтверждать после проверки маршрута', { kind: 'rule', question })
  const proposal = api.submit('dot', { project, type: 'rule', question, text: 'Подтверждать сразу' })
  assert.equal(proposal.outcome, 'conflict')
  assert.equal(proposal.relatedId, rule.id)
  assert.equal(api.review('dot', { id: proposal.id, decision: 'confirm' }).code, 'no-confirm')
  assert.equal(api.candidates('dot', { project }).code, 'no-confirm')
  assert.deepEqual(api.candidates(owner, { project }).items.map(({ id, confidence }) => [id, confidence]),
    [[proposal.id, 'unverified']])
  assert.deepEqual(api.search('dot', { project, text: question }).items.map(({ id, answer }) => [id, answer]),
    [[rule.id, rule.answer]])
})
