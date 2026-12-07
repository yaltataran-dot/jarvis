import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openKnowledge } from '../bridge/knowledge.mjs'
import { createMemory } from '../bridge/memory.mjs'
import { createAutoLearner, extract } from '../bridge/autolearn.mjs'
import { offerFact } from '../bridge/confirmedFacts.mjs'
import { propose, shouldSkipRemember } from '../bridge/learn.mjs'
import { createPending, step } from '../bridge/memoryCapture.mjs'
import { formatRecall, recall } from '../bridge/recall.mjs'

/** Learning from ordinary talk: what is kept, what is not, and that a failure loses neither history nor the retry. */

let dir, kb, mem, lines
const log = (l) => lines.push(l)
const learner = (o = {}) => createAutoLearner({ mem, log, retryMs: [0, 0, 0], later: (fn) => setImmediate(fn), ...o })
const live = () => kb.list({ limit: 100 }).filter((r) => r.status === 'active')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jarvis-auto-'))
  kb = openKnowledge({ dir })
  mem = createMemory(kb)
  lines = []
})
afterEach(() => { try { kb.close() } catch { /* closed by the test */ } rmSync(dir, { recursive: true, force: true }) })

test('a fact proposal suppresses only the remember candidate from the user’s words', () => {
  const fact = { category: 'price', subject: 'Грузия', content: 'Поездка в Грузию стоит 30 рублей за километр.' }
  assert.equal(shouldSkipRemember('remember', fact), true)
  assert.equal(shouldSkipRemember('remember', null), false)
  for (const type of ['correction', 'decision', 'next', 'forget']) {
    assert.equal(shouldSkipRemember(type, fact), false)
  }
  const text = `Джарвис, запомни цены: ${fact.content}`
  assert.deepEqual(propose(mem, text, { factProposal: fact }), { action: 'none' })
  assert.equal(live().length, 0)
  assert.equal(propose(mem, text).action, 'candidate')
})

test('repeating an active unverified fact offers its original id and yes confirms only that id', () => {
  const pending = createPending()
  const fact = { category: 'price', subject: 'Грузия', content: 'Поездка в Грузию стоит 30 рублей за километр.' }
  const otherFact = { ...fact, subject: 'Армения', content: 'Поездка в Армению стоит 40 рублей за километр.' }
  const first = offerFact({ kb }, pending, fact, fact.content, { log })
  const other = offerFact({ kb }, pending, otherFact, otherFact.content)
  assert.equal(first.action, 'offered')
  assert.equal(other.action, 'offered')
  assert.notEqual(first.id, other.id)
  const repeat = { ...fact, subject: 'Оплата пробега', content: fact.content.slice(0, -1) }
  assert.deepEqual(offerFact({ kb }, pending, repeat, repeat.content, { log }), first)
  assert.equal(live().length, 2)
  assert.equal(pending.peek().id, first.id)
  assert.deepEqual(lines, Array(2).fill(`[memory] event=fact-offered category=price id=${first.id}`))
  assert.equal(kb.get(first.id).verified, false)
  const confirmed = step({ kb, mem }, pending, 'да')
  assert.equal(confirmed.action, 'saved')
  assert.equal(confirmed.id, first.id)
  assert.equal(kb.get(first.id).verified, true)
  assert.equal(kb.get(other.id).verified, false)
  assert.equal(pending.peek(), null)
})

test('an ordinary sentence with a rule in it is read as a candidate; the rest of the talk is not', () => {
  const r = extract('Слушай, диспетчерская принимает заказы с 8 до 20 по Москве. Мы всегда подтверждаем поездку водителю за час до выезда. Как там погода?')
  assert.deepEqual(r.facts.map((f) => f.kind), ['dispatch', 'rule'])
  assert.equal(r.skipped.question, 1)
  assert.match(r.facts[0].content, /^Диспетчерская принимает заказы с 8 до 20/)
})

test('not kept: guesses, tasks, questions, changing figures and states, secrets, the model\'s words', () => {
  for (const said of [
    'Наверное, комиссия составляет 15 процентов',
    'Покажи заказы за октябрь',
    'Сколько стоит заказ 27504?',
    'Заказ 27504 сейчас выполняется',
    'Баланс у меня 5000 рублей',
    'Цена заказа сегодня 4994 рубля',
    'Пароль от кабинета qwerty123, диспетчерская принимает заказы',
    'Обязательно проверь это сейчас',
  ]) assert.equal(extract(said).facts.length, 0, said)
  // A standing sum is a rule, a price of an order is not.
  assert.equal(extract('Минимальная цена заказа 3000 рублей').facts.length, 1)
})

test('a word like «всегда» in recognised chatter is not a rule', () => {
  for (const said of ['То есть байкал всегда остается', 'Знай лондон всегда позади понял']) assert.equal(extract(said).facts.length, 0, said)
  for (const said of ['Всегда отвечай мне коротко и по делу', 'Водителю нельзя брать наличные без чека']) assert.equal(extract(said).facts.length, 1, said)
})

test('a candidate is stored unconfirmed, with its source, and is not a fact until confirmed', async () => {
  const a = learner()
  a.enqueue({ project: 'yug-transfer', text: 'Диспетчерская принимает заказы с 8 до 20 по Москве.' })
  await a.drain()
  const [rec] = live()
  assert.equal(rec.verified, false)
  assert.equal(rec.provenance, 'extracted')
  assert.equal(rec.source, 'auto:remember')
  assert.ok(rec.createdAt)
  assert.equal(kb.search('диспетчерская', { verifiedOnly: true }).length, 0, 'not a fact')
  const seen = recall(mem, 'до скольки диспетчерская принимает заказы', { project: 'yug-transfer' })
  // Stage 3 C keeps unconfirmed automatic learning out of the prompt.
  assert.deepEqual(seen.knowledge, [])
  assert.equal(formatRecall(seen), null)
  assert.equal(a.status().candidates, 1)
})

test('the same exchange read twice, and read again after a restart of the queue, makes one candidate', async () => {
  const x = { project: 'yug-transfer', text: 'Диспетчерская принимает заказы с 8 до 20 по Москве.' }
  const a = learner()
  a.enqueue(x); await a.drain()
  assert.equal(a.enqueue(x), false, 'the queue knows it')
  const b = learner() // a new queue knows nothing: the base does
  b.enqueue(x); await b.drain()
  assert.equal(live().length, 1)
  assert.equal(b.status().duplicates, 1)
})

test('a changed value does not overwrite a confirmed fact: it is a candidate pointing at it', async () => {
  const old = kb.add({ kind: 'fact', project: 'shared', topic: 'пользователь', answer: 'диспетчерская принимает заказы с 8 до 20 по Москве', provenance: 'user-explicit' })
  const a = learner()
  a.enqueue({ project: 'yug-transfer', text: 'Диспетчерская принимает заказы с 9 до 21 по Москве.' })
  await a.drain()
  assert.equal(a.status().conflicts, 1)
  assert.equal(kb.get(old.id).verified, true, 'the old one stands')
  const cand = live().find((r) => r.id !== old.id)
  assert.equal(cand.verified, false)
  assert.equal(cand.relatedId, old.id)
  // Confirmed by the owner, the old value goes to history.
  assert.deepEqual(kb.confirm(cand.id).superseded, [old.id])
  assert.equal(kb.get(old.id).status, 'superseded')
})

test('handled by «запомни» or the capture rules: not read a second time', async () => {
  const a = learner()
  a.enqueue({ project: 'jarvis', text: 'Запомни, что диспетчерская принимает заказы с 8 до 20', handled: true })
  a.enqueue({ project: 'jarvis', text: 'Запомни, что клиенты платят наличными водителю' })
  await a.drain()
  assert.equal(live().filter((r) => r.source === 'auto:remember').length, 0)
})

test('a write that fails is retried and then kept; the history is untouched', async () => {
  mem.episodes.add({ project: 'yug-transfer', kind: 'request', summary: 'Диспетчерская принимает заказы с 8 до 20 по Москве' })
  const realAdd = kb.add.bind(kb)
  let fails = 2
  kb.add = (...args) => { if (fails-- > 0) throw new Error('database is locked'); return realAdd(...args) }
  const a = learner()
  a.enqueue({ project: 'yug-transfer', text: 'Диспетчерская принимает заказы с 8 до 20 по Москве.' })
  await a.drain()
  assert.equal(live().filter((r) => r.source === 'auto:remember').length, 1, 'kept after the retries')
  assert.equal(a.status().failed, 0)
  assert.ok(a.status().retries >= 1)
  assert.ok(lines.some((l) => /retry/.test(l)), 'told in the log')
  assert.equal(mem.episodes.recent({ kind: 'request' }).length, 1, 'the history stays')
})

test('a queued exchange stays in flight while waiting for a retry', async () => {
  const x = { project: 'yug-transfer', text: 'Диспетчерская принимает заказы с 8 до 20 по Москве' }
  mem.episodes.add({ project: x.project, kind: 'request', summary: x.text })
  const realAdd = kb.add.bind(kb)
  kb.add = () => { throw new Error('database is locked') }
  let schedule
  const scheduled = new Promise((resolve) => { schedule = resolve })
  const a = learner({ later: schedule })
  assert.equal(a.enqueue(x), true)
  const retry = await scheduled
  assert.equal(a.status().pending, 1)
  assert.equal(a.enqueue(x), false)
  assert.equal(a.recover(), 0)
  kb.add = realAdd
  retry()
  await a.drain()
  assert.equal(a.status().pending, 0)
  assert.equal(a.status().done, 1)
})

test('recover reads only unmarked requests within its time window', async () => {
  const now = Date.now()
  let at = now - 7 * 3600_000
  mem = createMemory(kb, { now: () => new Date(at) })
  const project = 'yug-transfer'
  mem.episodes.add({ project, kind: 'request', summary: 'Диспетчерская принимает заказы с 8 до 20 по Москве' })
  at = now - 5 * 3600_000
  mem.episodes.add({ project, kind: 'request', summary: 'Мы всегда подтверждаем поездку водителю за час до выезда' })

  const a = learner()
  assert.equal(a.recover(), 1)
  await a.drain()
  const records = live()
  assert.equal(records.length, 1)
  assert.match(records[0].answer, /подтверждаем поездку/)
})

test('a write that keeps failing is given up loudly; nothing is lost from the history, nothing is said to be saved', async () => {
  mem.episodes.add({ project: 'yug-transfer', kind: 'request', summary: 'Диспетчерская принимает заказы с 8 до 20 по Москве' })
  const realAdd = kb.add.bind(kb)
  kb.add = () => { throw new Error('disk full') }
  const a = learner()
  a.enqueue({ project: 'yug-transfer', text: 'Диспетчерская принимает заказы с 8 до 20 по Москве.' })
  await a.drain()
  assert.equal(a.status().failed, 1)
  assert.equal(a.status().candidates, 0)
  assert.match(a.status().lastError, /./)
  assert.ok(lines.some((l) => /gave up/.test(l)))
  assert.equal(mem.episodes.recent({ kind: 'request' }).length, 1)
  assert.equal(mem.episodes.recent({ kind: 'status' }).length, 0, 'no mark, so recover() will try again')
  // The disk is back: recover() reads the request again, once.
  kb.add = realAdd
  const b = learner()
  assert.equal(b.recover(), 1)
  await b.drain()
  assert.equal(live().filter((r) => r.source === 'auto:remember').length, 1)
  assert.equal(b.recover(), 0, 'marked now')
})

// ---- across real process restarts --------------------------------------------------------------------------------

const BRIDGE = new URL('../bridge/', import.meta.url).href
function process_(body) {
  const code = `
    import { openKnowledge } from '${BRIDGE}knowledge.mjs'
    import { createMemory } from '${BRIDGE}memory.mjs'
    import { createAutoLearner } from '${BRIDGE}autolearn.mjs'
    import { formatRecall, recall } from '${BRIDGE}recall.mjs'
    const kb = openKnowledge({ dir: process.argv[1] })
    const mem = createMemory(kb)
    const out = await (async () => { ${body} })()
    kb.close()
    console.log(JSON.stringify(out))
  `
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, dir], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout.trim().split('\n').pop())
}

test('a rule told in passing is found in a new dialog after a restart, once', () => {
  kb.close()
  const said = 'Мы всегда подтверждаем поездку водителю за час до выезда.'
  // Process 1: the exchange happens (the request is in the history), the learner reads it, the process ends.
  const first = process_(`
    mem.episodes.add({ project: 'yug-transfer', kind: 'request', summary: ${JSON.stringify(said)} })
    const a = createAutoLearner({ mem })
    a.enqueue({ project: 'yug-transfer', text: ${JSON.stringify(said)} })
    await a.drain()
    return a.status()
  `)
  assert.equal(first.candidates, 1)
  // Process 2: a new dialog with no history and no queue. Reading the history again adds nothing.
  const second = process_(`
    const a = createAutoLearner({ mem })
    const n = a.recover()
    await a.drain()
    const r = recall(mem, 'за сколько подтверждать поездку водителю', { project: 'yug-transfer' })
    return { n, text: formatRecall(r, 'ru'), count: kb.list({ limit: 100 }).filter((x) => x.source === 'auto:remember').length }
  `)
  assert.equal(second.n, 0, 'already marked')
  assert.equal(second.count, 1, 'one candidate')
  // Stage 3 C: the candidate is not given as knowledge after a restart. The owner's own past words may still come
  // back as history (stage 1 past-exchange recall), labelled so — never as a fact to rely on.
  const lines = second.text.split('\n').slice(1)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^— Раньше спрашивал \(история\)/)
  assert.doesNotMatch(second.text, /подтверждено пользователем|не подтверждено, может быть неверно/)
})

test('a crash before the learner ran: the next process finds the request and reads it, once', () => {
  kb.close()
  process_(`mem.episodes.add({ project: 'yug-transfer', kind: 'request', summary: 'Детское кресло для клиента выдаётся бесплатно по запросу' }); return 1`)
  const r = process_(`
    const a = createAutoLearner({ mem })
    const n = a.recover(); await a.drain()
    const again = a.recover()
    return { n, again, count: kb.list({ limit: 100 }).filter((x) => x.source === 'auto:remember').length }
  `)
  assert.deepEqual(r, { n: 1, again: 0, count: 1 })
})
