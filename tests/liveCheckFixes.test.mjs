import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DB, openKnowledge } from '../bridge/knowledge.mjs'
import { createMemory } from '../bridge/memory.mjs'
import { createMemoryApi } from '../bridge/memoryApi.mjs'
import { createUsageLog } from '../bridge/memoryUsage.mjs'
import { createMemoryOwner, listDocs, readDoc, readProjectStatus, mskDay } from '../bridge/memoryOwner.mjs'
import { recall } from '../bridge/recall.mjs'
import { correctionQuality } from '../bridge/candidateQuality.mjs'
import { propose } from '../bridge/learn.mjs'
import { createDelegationMemory, readerFor, usedRefs } from '../bridge/delegationMemory.mjs'
import { displayServer, writtenResult } from '../bridge/panels.mjs'

/** Owner TZ 07.12.2026 «устранение замечаний по результатам живой проверки этапа №3». */
let dir, kb, mem, api, usage, owner, clock
const now = () => new Date(clock)

beforeEach(() => {
  clock = Date.parse('2026-12-07T06:30:00Z')
  dir = mkdtempSync(join(tmpdir(), 'jarvis-livefix-'))
  kb = openKnowledge({ dir, now })
  mem = createMemory(kb, { now })
  api = createMemoryApi({ kb, mem, now })
  usage = createUsageLog(kb[DB], { now })
  owner = createMemoryOwner({ kb, mem, api, usage, now })
})
afterEach(() => { kb.close(); rmSync(dir, { recursive: true, force: true }) })

const confirmed = (o) => { const r = kb.add({ provenance: 'user-explicit', ...o }); kb.confirm(r.id); return r }
const lessonCandidate = (problem) => {
  const r = api.submit('codex', { project: 'tech', type: 'lesson', question: problem, text: 'правильный способ проверен', cause: 'причина найдена', fix: 'правильный способ проверен' })
  assert.equal(r.ok, true, JSON.stringify(r))
  return { id: r.id }
}

test('§3/§4 recall: naming «Юг-Трансфер» no longer hides a confirmed price (the name picks the project, it is not asked about)', () => {
  const price = confirmed({ project: 'shared', question: 'Цены: Абхазия', answer: 'Полигон «Абхазия». Цены за километр: стандарт восемьдесят рублей' })
  const ids = (q) => recall(mem, q).knowledge.map((r) => r.id)
  assert.deepEqual(ids('сколько стоит километр в Абхазии'), [price.id])
  assert.deepEqual(ids('юг-трансфер сколько стоит километр в Абхазии'), [price.id], 'missed before the fix: «транс» counted against the record')
})

test('§2/§5 inventory: counts per type and state, all pending, confirmed skills by name — the same numbers as the panel', () => {
  confirmed({ project: 'tech', question: 'Где стенд?', answer: 'В /root' })
  kb.add({ project: 'jarvis', question: 'кандидат один', answer: 'значение один', provenance: 'extracted' })
  lessonCandidate('урок кандидат о перезапуске моста')
  const inv = owner.inventory()
  assert.equal(inv.totals.knowledge.confirmed, 1)
  assert.equal(inv.totals.knowledge.candidates, 1)
  assert.equal(inv.totals.lesson.candidates, 1)
  assert.equal(inv.pendingAll, 2)
  const panel = owner.candidates({})
  assert.equal(panel.total, inv.pendingAll, 'the voice count and the panel count are one number')
  assert.deepEqual(panel.byType, { knowledge: 1, lesson: 1 })
  assert.match(panel.scope, /без ограничения по дате/)
})

test('§5 «сегодня» is the Moscow day: a candidate made at 00:30 MSK is today, though its UTC date is yesterday', () => {
  clock = Date.parse('2026-12-06T21:30:00Z') // 00:30 MSK, 07.12
  kb.add({ project: 'jarvis', question: 'ночной кандидат', answer: 'значение ночью', provenance: 'extracted' })
  clock = Date.parse('2026-12-07T00:30:00Z') // 03:30 MSK, 07.12
  assert.equal(mskDay(now()), '2026-12-07')
  const today = owner.learned({})
  assert.equal(today.items.length, 1, 'the UTC day (07.12) missed a record created 06.12 21:30 UTC')
  assert.match(today.period, /07\.12\.2026 по московскому времени/)
})

test('§2 an empty «today» list carries the whole memory, so «нет навыков» cannot be said from it', () => {
  clock = Date.parse('2026-12-05T10:00:00Z')
  const lesson = lessonCandidate('старый урок о перезапуске моста')
  assert.equal(api.review('claude', { target: 'lesson', id: lesson.id, decision: 'confirm', evidence: 'проверено тестом' }).ok, true)
  clock = Date.parse('2026-12-07T06:30:00Z')
  const r = owner.learned({ type: 'lesson' })
  assert.equal(r.items.length, 0)
  assert.equal(r.allTime.totals.lesson.confirmed, 1)
})

test('§3 usage: «знания» covers all types; offered, claimed and checked results are kept apart; a filtered empty list says the log is not empty', () => {
  const l = lessonCandidate('урок о журнале использования памяти')
  usage.record({ taskRef: 'j-1', principal: 'gpt', target: 'lesson', id: l.id, event: 'offered' })
  usage.markClaimed('j-1', 'lesson', l.id)
  const all = owner.used({})
  assert.equal(all.items.length, 1)
  assert.equal(all.items[0].who, 'GPT')
  const byKnowledge = owner.used({ type: 'knowledge' })
  assert.equal(byKnowledge.items.length, 0)
  assert.equal(byKnowledge.otherTypes, 1, 'before: an empty list, read aloud as «журнал пуст»')
  const s = all.summary.byWho.GPT
  assert.deepEqual([s.offered, s.appliedClaimedByHelper, s.appliedSucceeded], [1, 1, 0], 'a claim is not a success')
})

test('§6 candidate filter: scraps, small talk, stops, «не сейчас» and behaviour instructions are not candidates; real corrections are', () => {
  for (const [value, question, reason] of [
    ['все', 'какой класс поездки', 'fragment'], ['естественно', 'какой класс поездки', 'fragment'],
    ['спасибо стоп', 'сколько стоит поездка', 'small-talk'], ['привет', 'сколько стоит поездка', 'small-talk'],
    ['не сейчас', 'сделай отчёт за неделю', 'temporary'],
    ['ничего не надо просто выполни команду', 'старые совместные операции смешать', 'behaviour-rule'],
  ]) assert.equal(correctionQuality(value, question).reason, reason, value)
  for (const [value, question] of [
    ['у нас включена автопубликация поэтому ничего нажимать мне не надо', 'что мне остаётся сделать для публикации'],
    ['минивэн девяносто рублей за километр', 'сколько стоит минивэн'], ['янтарный', 'какого цвета объект Запад-5'],
    ['без подтверждения банка', 'как проходит оплата картой'], ['тоже девяносто', 'сколько стоит минивэн за километр'],
  ]) assert.equal(correctionQuality(value, question).ok, true, value)
  // codex audit 07.12.2026: a long scrap with one meaningful word is a fragment
  assert.equal(correctionQuality('естественно всё если маршрут', 'рассчитай стоимость поездки в Симферополь').reason, 'fragment')
  assert.equal(correctionQuality('нет нет без подтверждения просто отправь', 'отправить письмо').reason, 'behaviour-rule')
})

test('§6 propose: a scrap is not written (said why); a real correction is a candidate with its source and justification', () => {
  const ctx = { project: 'jarvis', lastQuestion: 'какой класс поездки', lastAnswer: 'Стандарт, сэр.', lastAt: now().toISOString(), now }
  const scrap = propose(mem, 'нет, правильно: естественно все', ctx)
  assert.equal(scrap.action, 'incomplete')
  assert.equal(scrap.reason, 'fragment')
  assert.equal(kb[DB].prepare('SELECT COUNT(*) n FROM knowledge').get().n, 0)
  const real = propose(mem, 'нет, правильно: комфорт для группы из пяти человек', ctx)
  assert.equal(real.action, 'candidate')
  const row = kb[DB].prepare('SELECT source, evidence FROM knowledge WHERE id = ?').get(real.id)
  assert.match(row.source, /^voice:correction/)
  assert.match(row.evidence, /Исправление владельца к вопросу «какой класс поездки»/)
})

test('§3/§12 delegation: GPT gets the confirmed records it may read, offered is logged, the helper’s claim is marked but not a success', () => {
  const rec = confirmed({ project: 'tech', question: 'Как перезапустить мост JARVIS', answer: 'systemctl restart jarvis-bridge, затем проверить /health' })
  const d = createDelegationMemory({ api, usage })
  const pack = d.pack('как перезапустить мост JARVIS после обновления', 'gpt', 2000)
  assert.deepEqual(pack.refs, [`knowledge#${rec.id}`])
  assert.match(pack.text, /```experience/)
  assert.equal(d.offered('j-20261207-aaaaaa', 'gpt', pack.refs), 1)
  const answer = 'Готово.\n```experience\n{"result":"описал перезапуск","used":["knowledge#' + rec.id + '","lesson#999"]}\n```'
  assert.deepEqual(d.finished('j-20261207-aaaaaa', answer).claimed, [`knowledge#${rec.id}`], 'only offered refs')
  const events = usage.eventsOfTask('j-20261207-aaaaaa')
  assert.deepEqual(events.map((e) => [e.event, e.detail]), [['offered', 'applied-claimed']])
  assert.deepEqual(usedRefs('used: knowledge#1'), [], 'a plain claim without the block is not counted')
})

test('§3 delegation: Dot has no memory rights (stage 4), and a pack never pushes a task over the hub’s limit', () => {
  confirmed({ project: 'tech', question: 'Как перезапустить мост JARVIS', answer: 'systemctl restart jarvis-bridge' })
  const d = createDelegationMemory({ api, usage })
  assert.equal(readerFor('dot'), null)
  assert.deepEqual(d.pack('как перезапустить мост JARVIS', 'dot', 2000).refs, [])
  const tight = d.pack('как перезапустить мост JARVIS', 'gpt', 50)
  assert.deepEqual([tight.text, tight.refs], ['', []])
})

test('§9 project status comes from the dated file, and its absence is said, not guessed', () => {
  assert.match(readProjectStatus(join(dir, 'none.json')).unavailable, /нет/)
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ stage: 3, acceptedByOwner: false, updatedAt: '2026-12-07' }))
  const s = readProjectStatus(join(dir, 'status.json'))
  assert.equal(s.acceptedByOwner, false)
  assert.match(s.source, /файл состояния проекта/)
})

test('§10 documents: listed newest first, shown whole; nothing outside the folder', () => {
  const docs = join(dir, 'docs')
  mkdirSync(docs)
  const body = '# ТЗ: проверка\n\n' + Array.from({ length: 300 }, (_, i) => `${i + 1}. Пункт <${i}> & «текст»`).join('\n')
  writeFileSync(join(docs, 'tz-1.md'), body)
  writeFileSync(join(dir, 'secret.md'), 'не отсюда')
  assert.equal(listDocs(docs)[0].title, 'ТЗ: проверка')
  assert.equal(readDoc(docs, 'tz-1.md').text, body, 'word for word')
  assert.equal(readDoc(docs, '../secret.md').ok, false)
  assert.equal(readDoc(docs, 'nope.md').code, 'no-such-document')
})

test('§10 a written result stays on screen: the owner’s next word («спасибо», «стоп») does not take it away', async () => {
  const blades = []
  const server = displayServer(() => {}, (b) => blades.push(b))
  const tools = server.instance._registeredTools
  assert.ok(writtenResult('<pre class="hud-copy">x</pre>'))
  assert.equal(writtenResult('<p>просто панель</p>'), false)
  await tools.display.handler({ title: 'ТЗ', html: '<pre class="hud-copy">полный текст</pre>' }, {})
  assert.deepEqual([blades.at(-1).hold, blades.at(-1).size], ['sticky', 'tall'], 'was «turn»: closed by the next word')
  await tools.blade.handler({ kind: 'markup', title: 'Промпт', html: '<pre class="hud-copy">промпт</pre>' }, {})
  assert.equal(blades.at(-1).hold, 'sticky')
  await tools.display.handler({ title: 'Погода', html: '<p>+5</p>' }, {})
  assert.equal(blades.at(-1).hold, 'turn', 'an ordinary panel still closes as before')
})

test('§12 a Russian task finds an English skill through the model’s memoryQuery (live check: nothing was offered)', () => {
  const r = api.submit('codex', { project: 'tech', type: 'skill', topic: 'How do I rebuild the production web page?',
    text: 'Run npx vite build with the production URLs\nSwitch the current release symlink', checks: 'The page loads with the new build' })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(api.review('claude', { target: 'skill', id: r.id, decision: 'confirm', evidence: 'проверено сборкой' }).ok, true)
  const d = createDelegationMemory({ api, usage })
  const task = 'Опиши кратко по шагам, как пересобрать рабочую веб-страницу JARVIS'
  assert.deepEqual(d.pack(task, 'gpt', 2000).refs, [], 'the Russian words alone do not reach the English record')
  assert.deepEqual(d.pack(task, 'gpt', 2000, { query: 'rebuild production web page · пересобрать веб-страницу' }).refs, [`skill#${r.id}`])
})

test('codex audit 07.12: a record about «Юг-Трансфер» itself is still found; «hud-copy-disabled» does not pin a panel', () => {
  const about = confirmed({ project: 'yug-transfer', question: 'Что такое Юг-Трансфер', answer: 'Компания пассажирских перевозок' })
  assert.deepEqual(recall(mem, 'что такое Юг-Трансфер').knowledge.map((r) => r.id), [about.id])
  assert.equal(writtenResult('<pre class="hud-copy-disabled">x</pre>'), false)
  assert.equal(writtenResult('<pre class="big hud-copy">x</pre>'), true)
})

test('codex audit 07.12: usage counts — an offer with both outcomes is not «open»; otherTypes is the whole log', () => {
  const l = lessonCandidate('урок о подсчёте использования памяти')
  for (let i = 0; i < 60; i++) usage.record({ taskRef: `j-${i}`, principal: 'codex', target: 'lesson', id: l.id, event: 'offered' })
  usage.record({ taskRef: 'j-0', principal: 'codex', target: 'lesson', id: l.id, event: 'succeeded' })
  usage.record({ taskRef: 'j-0', principal: 'codex', target: 'lesson', id: l.id, event: 'failed' })
  const s = owner.used({ type: 'knowledge' })
  assert.equal(s.otherTypes, 62, 'was capped at 50')
  assert.equal(s.summary.byWho.Codex.offeredNotConfirmed, 59, 'was 60 − 1 − 1 = 58')
})

test('codex audit 07.12: «today» has an upper bound; a link in docs is not followed', async () => {
  clock = Date.parse('2026-12-08T06:00:00Z') // tomorrow
  kb.add({ project: 'jarvis', question: 'завтрашний кандидат', answer: 'значение завтра', provenance: 'extracted' })
  clock = Date.parse('2026-12-07T06:30:00Z')
  assert.equal(owner.learned({}).items.length, 0)
  assert.equal(owner.inventory().today.knowledge.newCandidates, 0)
  const { symlinkSync } = await import('node:fs')
  const docs = join(dir, 'docs2'); mkdirSync(docs)
  writeFileSync(join(dir, 'outside.md'), 'вне папки')
  symlinkSync(join(dir, 'outside.md'), join(docs, 'link.md'))
  assert.deepEqual(listDocs(docs), [])
  assert.equal(readDoc(docs, 'link.md').ok, false)
})

test('codex audit 07.12: a record made in the owner’s name is in the owner’s queue and the owner may confirm it; helpers still may not confirm their own', () => {
  kb[DB].prepare("INSERT INTO knowledge (kind, project, topic, question, answer, provenance, source, status, confidence, created_at, updated_at) SELECT kind, project, topic, 'owner made', 'owner value', provenance, 'agent:owner', status, confidence, created_at, updated_at FROM knowledge WHERE id = ?")
    .run(api.submit('codex', { project: 'tech', type: 'fact', question: 'шаблон', text: 'значение шаблона' }).id)
  const own = kb[DB].prepare("SELECT id FROM knowledge WHERE source = 'agent:owner'").get().id
  assert.ok(owner.candidates({}).items.some((i) => i.target === 'knowledge' && i.id === own), 'was hidden from the owner')
  assert.equal(owner.candidates({}).byType.knowledge, owner.inventory().totals.knowledge.candidates, 'queue = counts')
  const codexOwn = api.submit('codex', { project: 'tech', type: 'fact', question: 'свой факт', text: 'своё значение codex' })
  assert.equal(api.review('codex', { target: 'knowledge', id: codexOwn.id, decision: 'confirm', evidence: 'сам себе' }).ok, false)
  assert.equal(owner.decide({ target: 'knowledge', id: own, decision: 'confirm', evidence: 'проверил владелец' }).ok, true)
})

test('§8 roadmap: closed tasks leave the active list by themselves, the history keeps them', () => {
  writeFileSync(join(dir, 'roadmap.json'), JSON.stringify({ stage: 3, tasks: [
    { id: 'a', title: 'сделано', status: 'closed' }, { id: 'b', title: 'идёт', status: 'active' }, { id: 'c', title: 'ждёт', status: 'awaiting-owner' }] }))
  const s = readProjectStatus(join(dir, 'roadmap.json'))
  assert.deepEqual(s.activeTasks.map((t) => t.id), ['b', 'c'])
  assert.equal(s.closedTasks, 1)
  assert.equal(s.tasks.length, 3, 'history kept')
})
