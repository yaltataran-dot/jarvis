import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DB, migrateKnowledge, openKnowledge, restoreKnowledge } from '../bridge/knowledge.mjs'
import { EPISODES_MAX, createMemory, retention } from '../bridge/memory.mjs'
import { createAutoLearner } from '../bridge/autolearn.mjs'
import { continuesTask, formatRecall, projectFor, recall, recallLog } from '../bridge/recall.mjs'
import { detect, learnNote, propose } from '../bridge/learn.mjs'
import { analyze } from '../bridge/memoryReview.mjs'
import { runMemory } from '../bridge/memoryAdmin.mjs'
import { decide, notesFor } from '../bridge/knowledgeRoute.mjs'
import { trialRun } from '../bridge/vzPrivacy.mjs'
import { overlap, stems } from '../bridge/memoryText.mjs'

let dir, kb, mem, clock
const tick = () => new Date((clock += 1000))
const open = () => {
  kb = openKnowledge({ dir, now: tick })
  mem = createMemory(kb, { now: tick })
}
const reopen = () => {
  kb.close()
  open()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jarvis-mem-'))
  clock = Date.parse('2026-10-21T10:00:00Z')
  open()
})
afterEach(() => {
  kb.close()
  rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------- 1. a rule survives a restart

test('1. a confirmed rule is saved, survives a restart, and is found again', () => {
  const r = kb.add({ kind: 'rule', answer: 'Не перезапускать production-сервисы без отдельного согласования', provenance: 'user-explicit', source: 'cli' })
  assert.equal(r.kind, 'rule')
  assert.equal(r.project, 'jarvis')
  reopen()
  const found = recall(mem, 'можно перезапустить сервисы?', { now: tick })
  assert.deepEqual(found.used.knowledge, [r.id])
  assert.equal(found.knowledge[0].verified, true)
  assert.match(formatRecall(found), /подтверждено пользователем.*Не перезапускать production-сервисы/)
})

// ---------------------------------------------------------------- 2. working memory

test('2. an unfinished task is restored after a restart with its goal, steps, limits and next step', () => {
  const t = mem.tasks.start({ project: 'jarvis', goal: 'Настроить резервное копирование базы знаний', constraints: ['не трогать production'], pending: ['проверить копию'] })
  mem.tasks.step(t.id, { done: 'сделана копия через VACUUM INTO', stage: 'проверка', next: 'проверить копию', message: 'копия 28 КБ' })
  reopen()
  const back = mem.tasks.current('jarvis')
  assert.equal(back.id, t.id)
  assert.equal(back.status, 'active')
  assert.equal(back.stage, 'проверка')
  assert.deepEqual(back.done, ['сделана копия через VACUUM INTO'])
  assert.deepEqual(back.constraints, ['не трогать production'])
  assert.equal(back.next, 'проверить копию')
  assert.deepEqual(back.recent, ['копия 28 КБ'])
  // History: the request and the step, in order.
  assert.deepEqual(mem.episodes.forTask(t.id).map((e) => e.kind), ['request', 'action'])
})

test('2. a finished task is closed, its working state cleared, its result and history kept', () => {
  const t = mem.tasks.start({ project: 'jarvis', goal: 'Проверить диск' })
  mem.tasks.step(t.id, { done: 'df -h' })
  const done = mem.tasks.finish(t.id, 'места достаточно')
  assert.equal(done.status, 'done')
  assert.deepEqual(done.done, [])
  assert.equal(done.result, 'места достаточно')
  reopen()
  assert.equal(mem.tasks.current('jarvis'), null, 'nothing open to inherit')
  assert.deepEqual(mem.episodes.forTask(t.id).map((e) => e.kind), ['request', 'action', 'result'])
  assert.throws(() => mem.tasks.step(t.id, { done: 'ещё' }), { code: 'closed' })
})

test('2. errors and interruptions show in the task status', () => {
  const a = mem.tasks.start({ project: 'jarvis', goal: 'Обновить мост' })
  assert.equal(mem.tasks.interrupt(a.id, 'bridge restarted').status, 'interrupted')
  assert.equal(mem.tasks.current('jarvis').lastError, 'bridge restarted')
  assert.equal(mem.tasks.resume(a.id).status, 'active')
  const f = mem.tasks.fail(a.id, 'npm test упал')
  assert.equal(f.status, 'failed')
  assert.equal(f.lastError, 'npm test упал')
  const c = mem.tasks.start({ project: 'jarvis', goal: 'Временная' })
  assert.equal(mem.tasks.clear(c.id).status, 'cleared')
  assert.equal(mem.tasks.current('jarvis'), null)
})

test('2. a new, unrelated question does not inherit the open task; a continuation does', () => {
  mem.tasks.start({ project: 'jarvis', goal: 'Настроить резервное копирование базы знаний', next: 'проверить копию' })
  assert.equal(recall(mem, 'какая погода в Москве', { now: tick }).task, null)
  assert.ok(recall(mem, 'продолжим', { now: tick }).task)
  assert.ok(recall(mem, 'как там резервное копирование?', { now: tick }).task)
  assert.equal(continuesTask('продолжим', null), false)
})

// ---------------------------------------------------------------- 3. another phrasing

test('3. a memory is found when the question is phrased differently, and an unrelated one is not mixed in', () => {
  const coffee = kb.add({ kind: 'preference', question: 'Какой кофе я люблю', answer: 'Капучино без сахара', provenance: 'user-explicit' })
  kb.add({ kind: 'fact', question: 'Где стоит сервер', answer: 'В Амстердаме', provenance: 'user-explicit' })
  const r = recall(mem, 'а кофе какой я обычно люблю пить?', { now: tick })
  assert.deepEqual(r.used.knowledge, [coffee.id])
  // Word forms and order: «перезапуск сервиса» against «перезапускать сервисы».
  const rule = kb.add({ kind: 'rule', answer: 'Перед перезапуском сервиса делать резервную копию', provenance: 'user-explicit' })
  assert.deepEqual(recall(mem, 'что нужно сделать перед перезапуском сервисов?', { now: tick }).used.knowledge, [rule.id])
  assert.deepEqual(recall(mem, 'расскажи анекдот', { now: tick }).used.knowledge, [])
})

test('3. a single shared word is not enough to pull a record in', () => {
  kb.add({ question: 'Какой кофе я люблю', answer: 'Капучино без сахара', provenance: 'user-explicit' })
  assert.deepEqual(recall(mem, 'сколько стоит кофе-машина в Москве сейчас', { now: tick }).used.knowledge, [])
})

test('3. the known limit: a synonym is a different word and is not found (no vectors)', () => {
  kb.add({ question: 'Какой кофе я люблю', answer: 'Капучино', provenance: 'user-explicit' })
  assert.deepEqual(recall(mem, 'что мне нравится из напитков', { now: tick }).used.knowledge, [])
})

test('stems: forms of a word share a stem; stop words drop out', () => {
  assert.deepEqual(stems('Какой кофе я люблю?'), ['кофе', 'любл'])
  assert.equal(overlap(stems('перезапустить сервисы'), 'перезапускать сервис'), 1)
})

// ---------------------------------------------------------------- 4–5. learning stays unverified

test('4. a correction of the last answer becomes a candidate tied to that question', () => {
  kb.add({ question: 'Во сколько планёрка', answer: 'В 10:00', provenance: 'model' })
  const r = propose(mem, 'Нет, правильно в 11:30 по понедельникам', { project: 'jarvis', lastQuestion: 'Во сколько планёрка' })
  assert.equal(r.type, 'correction')
  assert.equal(r.action, 'conflict')
  const c = kb.get(r.id)
  assert.equal(c.verified, false)
  assert.equal(c.provenance, 'extracted')
  assert.equal(c.question, 'Во сколько планёрка')
  assert.equal(c.answer, 'правильно в 11:30 по понедельникам'.replace(/^правильно\s+/, ''))
  assert.equal(c.relatedId, r.relatedId)
  assert.match(learnNote(r), /кандидат №\d+.*противоречит записи/)
})

test('4. «запомни» makes a candidate of the right kind; ordinary phrases and «нет, спасибо» make nothing', () => {
  assert.deepEqual(detect('Джарвис, запомни: никогда не удалять данные без согласования'), { type: 'remember', content: 'никогда не удалять данные без согласования', kind: 'rule' })
  assert.equal(detect('запомни что я предпочитаю короткие ответы').kind, 'preference')
  for (const phrase of ['какая погода', 'нет, спасибо', 'нет', 'нет, не надо', 'я люблю кофе']) {
    assert.equal(propose(mem, phrase, { lastQuestion: 'что-то' }).action, 'none', phrase)
  }
  // Plainly a correction, but of nothing known: nothing is written, and the user is asked to say it in full (learn.mjs).
  assert.equal(propose(mem, 'нет, правильно в 11:30 по понедельникам').action, 'incomplete', 'a correction of nothing is not learned')
  const r = propose(mem, 'запомни, что сервер JARVIS стоит в Амстердаме')
  assert.equal(r.action, 'candidate')
  assert.equal(kb.get(r.id).verified, false)
})

test('5. an unconfirmed assumption never becomes verified knowledge or a direct answer', () => {
  const r = propose(mem, 'запомни что столица Австралии Сидней')
  const rec = kb.get(r.id)
  assert.equal(rec.confidence, 'unverified')
  assert.equal(kb.search('Австралии', { verifiedOnly: true }).length, 0)
  // Saying it again is not evidence.
  assert.equal(propose(mem, 'запомни что столица Австралии Сидней').action, 'duplicate')
  assert.equal(kb.get(r.id).confidence, 'unverified')
  const seen = recall(mem, 'какая столица Австралии', { now: tick })
  // Stage 3 C keeps unconfirmed records out of ordinary recall and its prompt.
  assert.deepEqual(seen.knowledge, [])
  assert.equal(formatRecall(seen), null)
  // A model's answer stored as knowledge cannot answer directly either.
  kb.add({ question: 'Какая столица Австралии', answer: 'Сидней', provenance: 'model' })
  assert.equal(decide(kb, 'Какая столица Австралии').route, 'miss')
  // Only the user confirms.
  kb.confirm(r.id)
  assert.equal(kb.get(r.id).verified, true)
})

test('5. a lesson cause and fix stay hypotheses until the user confirms them with a check', () => {
  const l = mem.lessons.record({ project: 'jarvis', problem: 'Мост не стартует после обновления' })
  assert.equal(mem.lessons.setCause(l.id, 'не хватает node_modules', { provenance: 'model' }).causeStatus, 'hypothesis')
  assert.equal(mem.lessons.setFix(l.id, 'npm ci', { provenance: 'user-explicit' }).fixStatus, 'hypothesis', 'no check, no verified')
  assert.equal(mem.lessons.setFix(l.id, 'npm ci', { provenance: 'model', verification: 'запустился' }).fixStatus, 'hypothesis', 'not the user')
  const v = mem.lessons.setFix(l.id, 'npm ci', { provenance: 'user-confirmed', verification: 'мост поднялся, /health 200', regressionTest: 'tests/bridgeEnv.test.mjs' })
  assert.equal(v.fixStatus, 'verified')
  assert.ok(v.fixedAt)
})

// ---------------------------------------------------------------- 6. duplicates

test('6. a duplicate is not created: the same fact again, the same lesson again, the same skill again', () => {
  const a = propose(mem, 'запомни что резервные копии лежат в ./local')
  assert.equal(propose(mem, 'Запомни: резервные копии лежат в ./local').action, 'duplicate')
  assert.equal(kb.list({ confidence: 'unverified' }).length, 1)
  assert.equal(a.action, 'candidate')
  const l1 = mem.lessons.record({ project: 'jarvis', problem: 'Ошибка 429 лимит запросов', signature: 'turn:rate-limit' })
  const l2 = mem.lessons.record({ project: 'jarvis', problem: 'Ошибка 429 лимит запросов', signature: 'turn:rate-limit' })
  assert.equal(l1.id, l2.id)
  assert.equal(l2.occurrences, 2)
  const s = { project: 'jarvis', name: 'Проверка моста', appliesWhen: 'мост не отвечает', steps: ['systemctl status jarvis-bridge'], provenance: 'model' }
  const s1 = mem.skills.add(s)
  const s2 = mem.skills.add({ ...s, name: 'проверка  моста!' })
  assert.equal(s2.id, s1.id)
  assert.equal(s2.duplicate, true)
})

test('6. the candidate queue is bounded', () => {
  for (let i = 0; i < 50; i++) kb.add({ answer: `кандидат ${i} про разное ${i * 7}`, provenance: 'extracted', source: 'voice:remember' })
  assert.deepEqual(propose(mem, 'запомни что окна кабинета выходят на север'), { action: 'refused', type: 'remember', reason: 'queue-full' })
})

// ---------------------------------------------------------------- 7. contradictions

test('7. two different unconfirmed answers stay out of the recall conflict note', () => {
  kb.add({ question: 'Где лежат бэкапы', answer: 'В ./local', provenance: 'model' })
  kb.add({ question: 'Где лежат бэкапы', answer: 'В /var/backups', provenance: 'extracted' })
  const r = recall(mem, 'где лежат бэкапы', { now: tick })
  assert.equal(r.knowledge.length, 0)
  // Stage 3 C keeps both candidates out of the prompt, including conflict notes.
  assert.equal(r.conflicts.length, 0)
  assert.equal(formatRecall(r), null)
  assert.equal(decide(kb, 'Где лежат бэкапы').reason, 'conflict')
})

test('7. a confirmed answer is marked disputed when an unconfirmed candidate contradicts it', () => {
  const v = kb.add({ question: 'Во сколько планёрка', answer: 'В 11:30', provenance: 'user-explicit' })
  const c = propose(mem, 'нет, правильно в девять утра', { lastQuestion: 'Во сколько планёрка' })
  assert.equal(c.relatedId, v.id)
  const r = recall(mem, 'во сколько планёрка', { now: tick })
  assert.equal(r.conflicts.length, 0)
  assert.equal(r.knowledge[0].id, v.id)
  // Stage 3 C marks the confirmed record and hides the contradicting candidate.
  assert.deepEqual(r.knowledge.map((k) => k.id), [v.id])
  assert.equal(r.knowledge[0].disputed, true)
  assert.match(formatRecall(r), /оспаривается, ждёт решения владельца/)
  assert.doesNotMatch(formatRecall(r), /в девять утра/)
  assert.deepEqual(r.used, [{ target: 'knowledge', id: v.id }])
  // The direct route still answers with the confirmed one only once the conflict is settled: two answers is a miss.
  assert.equal(decide(kb, 'Во сколько планёрка').reason, 'conflict')
})

test('a kept owner correction records one linked lesson and counts accepted repetitions', () => {
  const question = 'Во сколько планёрка'
  const context = { project: 'yug-transfer', lastQuestion: question, lastAnswer: 'В 11:30. '.repeat(60), source: 'voice' }
  const phrase = 'нет, правильно в девять утра'
  const first = propose(mem, phrase, context)
  assert.equal(first.action, 'candidate')
  const [lesson] = mem.lessons.list({ project: context.project })
  assert.ok(lesson.problem.startsWith(question + ': В 11:30.'))
  assert.ok(lesson.problem.length <= 200)
  assert.equal(lesson.conditions, question)
  assert.equal(lesson.cause, 'предположительно: устаревший или неверный факт в ответе')
  assert.equal(lesson.causeStatus, 'hypothesis')
  assert.equal(lesson.fix, 'Правильно: в девять утра')
  assert.equal(lesson.fixStatus, 'hypothesis')
  const metadata = () => ({ ...kb[DB].prepare('SELECT source, task_ref FROM lessons WHERE id = ?').get(lesson.id) })
  assert.deepEqual(metadata(), { source: 'owner-correction:voice', task_ref: String(first.id) })
  assert.equal(propose(mem, phrase, context).action, 'duplicate')
  assert.equal(mem.lessons.get(lesson.id).occurrences, 1)

  kb.retire(first.id, 'повторная проверка')
  const rival = kb.add({ project: context.project, question, answer: 'В 11:30', provenance: 'user-explicit' })
  const second = propose(mem, phrase, { ...context, lastAnswer: 'Ответ был в 11:30' })
  assert.equal(second.action, 'conflict')
  assert.equal(second.relatedId, rival.id)
  assert.deepEqual(mem.lessons.list().map((l) => [l.id, l.occurrences]), [[lesson.id, 2]])
  assert.equal(metadata().task_ref, String(second.id))
})

test('incomplete and refused corrections leave no lessons, and a trial rolls back both records', () => {
  const context = { lastQuestion: 'Во сколько планёрка', lastAnswer: 'В 11:30' }
  assert.equal(propose(mem, 'исправь предыдущее значение', context).action, 'incomplete')
  assert.equal(propose(mem, 'нет, правильно password=MySecretPassword123', context).reason, 'secret')
  assert.deepEqual(mem.lessons.list(), [])

  trialRun(kb, () => {
    const made = propose(mem, 'нет, правильно в девять утра', context)
    assert.equal(made.action, 'candidate')
    assert.ok(kb.get(made.id))
    assert.equal(mem.lessons.list().length, 1)
  })
  assert.deepEqual(kb.list(), [])
  assert.deepEqual(mem.lessons.list(), [])
  assert.equal(propose(mem, 'нет, правильно в девять утра', { ...context, lastAnswer: '' }).action, 'candidate')
  assert.deepEqual(mem.lessons.list(), [])
})

test('a correction longer than a usual lesson fix can still be reviewed', () => {
  const correction = 'Подтверждать заявки после проверки расписания. '.repeat(15).trim().slice(0, -1)
  const result = propose(mem, `нет, правильно ${correction}`, { lastQuestion: 'Когда подтверждать заявки', lastAnswer: 'Сразу' })
  assert.equal(result.action, 'candidate')
  const [lesson] = mem.lessons.list()
  assert.equal(lesson.fix, `Правильно: ${correction}`)
  assert.equal(mem.lessons.setFix(lesson.id, lesson.fix, { provenance: 'user-confirmed', verification: 'проверено' }).fixStatus, 'verified')
})

test('recall disputes linked candidates for facts without questions until the candidate is retired', () => {
  const fact = kb.add({ answer: 'Заказы диспетчерской принимаются с 8 до 20', provenance: 'user-explicit' })
  const candidate = kb.add({ answer: 'Только по будням', provenance: 'extracted', relatedId: fact.id, source: 'agent:codex' })
  const read = () => recall(mem, 'заказы диспетчерской', { now: tick })
  assert.equal(read().knowledge[0].disputed, true)
  assert.doesNotMatch(formatRecall(read()), /по будням/)
  kb.retire(candidate.id, 'закрыто')
  assert.equal(read().knowledge[0].disputed, false)
})

// ---------------------------------------------------------------- 8. projects

test('8. JARVIS and Yug-Transfer memories do not mix; shared ones reach both', () => {
  const j = kb.add({ kind: 'rule', answer: 'Голосовой ответ не длиннее двух предложений', provenance: 'user-explicit', project: 'jarvis' })
  const y = kb.add({ kind: 'rule', answer: 'Заказы трансфера подтверждать за сутки до поездки', provenance: 'user-explicit', project: 'yug-transfer' })
  const s = kb.add({ kind: 'preference', answer: 'Обращаться на вы, без длинных предложений', provenance: 'user-explicit', project: 'shared' })
  const yq = kb.add({ question: 'Кто диспетчер', answer: 'Ирина', provenance: 'user-explicit', project: 'yug-transfer' })
  assert.equal(projectFor('как дела у юг-трансфер с заказами'), 'yug-transfer')
  assert.equal(projectFor('ю в трансфер заказы'), 'yug-transfer')
  assert.equal(projectFor('какая погода'), 'jarvis')

  const inJarvis = recall(mem, 'какой длины предложений ответ', { project: 'jarvis', now: tick }).used.knowledge
  assert.ok(inJarvis.includes(j.id) && inJarvis.includes(s.id))
  assert.ok(!inJarvis.includes(y.id))
  const inYug = recall(mem, 'когда подтверждать заказы трансфера, и каких длин предложений', { project: 'yug-transfer', now: tick }).used.knowledge
  assert.ok(inYug.includes(y.id) && !inYug.includes(j.id))
  // The direct answer and the old notes path honour it too.
  assert.equal(decide(kb, 'Кто диспетчер', { project: 'jarvis' }).reason, 'unknown')
  assert.equal(decide(kb, 'Кто диспетчер', { project: 'yug-transfer' }).id, yq.id)
  assert.deepEqual(notesFor(kb, 'Кто диспетчер', { project: 'jarvis' }).notes, [])
  // A project's dedup and supersession stay inside it.
  const jq = kb.add({ question: 'Кто диспетчер', answer: 'Нет диспетчера', provenance: 'user-explicit', project: 'jarvis' })
  assert.equal(kb.get(yq.id).status, 'active')
  assert.equal(kb.get(jq.id).project, 'jarvis')
  // Tasks, lessons, skills are per project too.
  mem.tasks.start({ project: 'yug-transfer', goal: 'Подтвердить заказы на завтра' })
  assert.equal(mem.tasks.current('jarvis'), null)
  mem.lessons.record({ project: 'yug-transfer', problem: 'Панель заказов не загружается' })
  assert.deepEqual(mem.lessons.match('панель заказов не загружается', { project: 'jarvis' }), [])
  assert.throws(() => kb.add({ answer: 'x', provenance: 'user-explicit', project: 'other' }), { code: 'bad-project' })
})

// ---------------------------------------------------------------- 9. deletion

test('9. a deleted memory is gone and no longer used; a retired one is kept but not used', () => {
  const r = kb.add({ question: 'Пароль от вайфая в офисе где', answer: 'На стикере у роутера', provenance: 'user-explicit' })
  assert.deepEqual(recall(mem, 'где пароль от вайфая', { now: tick }).used.knowledge, [r.id])
  assert.equal(kb.remove(r.id), true)
  assert.deepEqual(recall(mem, 'где пароль от вайфая', { now: tick }).used.knowledge, [])
  const old = kb.add({ question: 'Какая версия Node на сервере', answer: '22', provenance: 'user-explicit' })
  kb.retire(old.id, 'обновили до 24')
  assert.equal(kb.get(old.id).status, 'retired')
  assert.equal(kb.get(old.id).retiredReason, 'обновили до 24')
  assert.deepEqual(recall(mem, 'какая версия node на сервере', { now: tick }).used.knowledge, [])
  assert.equal(decide(kb, 'Какая версия Node на сервере').reason, 'unknown')
})

// ---------------------------------------------------------------- 10. no model, no network

test('10. recall, learning and analysis never call a model or the network', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = () => {
    throw new Error('network used')
  }
  try {
    kb.add({ question: 'Какой кофе я люблю', answer: 'Капучино', provenance: 'user-explicit' })
    assert.equal(recall(mem, 'какой кофе я люблю', { now: tick }).knowledge.length, 1)
    assert.equal(propose(mem, 'запомни что чай без сахара').action, 'candidate')
    assert.ok(Array.isArray(analyze(mem)))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('10. a broken base is an empty recall, never an exception', () => {
  const broken = { kb: { findExact: () => { throw new Error('disk I/O error') }, search: () => [] } }
  const r = recall(broken, 'что угодно')
  assert.deepEqual(r.used.knowledge, [])
  assert.match(r.error, /disk I\/O/)
  assert.match(recallLog(r), /error="disk I\/O error"/)
  assert.equal(recall(null, 'что угодно').knowledge.length, 0)
  assert.equal(formatRecall(recall(null, 'x')), null)
})

// ---------------------------------------------------------------- 11. migration

/** Schema 1 exactly as it shipped (bridge/knowledge.mjs at 3e6c689). */
const V1 = `
CREATE TABLE knowledge (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('fact','preference','qa','self','note')),
  topic TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', qkey TEXT NOT NULL DEFAULT '', answer TEXT NOT NULL,
  provenance TEXT NOT NULL, confidence TEXT NOT NULL CHECK (confidence IN ('verified','unverified')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded')), volatile INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, confirmed_at TEXT, expires_at TEXT,
  hits INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX knowledge_qkey ON knowledge (qkey) WHERE qkey <> '';
CREATE VIRTUAL TABLE knowledge_fts USING fts5(question, answer, topic, content='knowledge', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER knowledge_ai AFTER INSERT ON knowledge BEGIN
  INSERT INTO knowledge_fts (rowid, question, answer, topic) VALUES (new.id, new.question, new.answer, new.topic);
END;
CREATE TRIGGER knowledge_ad AFTER DELETE ON knowledge BEGIN
  INSERT INTO knowledge_fts (knowledge_fts, rowid, question, answer, topic) VALUES ('delete', old.id, old.question, old.answer, old.topic);
END;
CREATE TRIGGER knowledge_au AFTER UPDATE OF question, answer, topic ON knowledge BEGIN
  INSERT INTO knowledge_fts (knowledge_fts, rowid, question, answer, topic) VALUES ('delete', old.id, old.question, old.answer, old.topic);
  INSERT INTO knowledge_fts (rowid, question, answer, topic) VALUES (new.id, new.question, new.answer, new.topic);
END;
PRAGMA user_version = 1;
`

function makeV1(folder) {
  const d = new DatabaseSync(join(folder, 'knowledge.db'))
  d.exec('PRAGMA journal_mode = WAL')
  d.exec(V1)
  const ins = d.prepare(
    "INSERT INTO knowledge (kind, topic, question, qkey, answer, provenance, confidence, status, source, created_at, updated_at, confirmed_at, hits) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'cli', '2026-10-17T05:45:30Z', '2026-10-17T05:45:30Z', ?, ?)",
  )
  ins.run('fact', 'JARVIS', 'Где стоит сервер', 'где стоит сервер', 'В Амстердаме', 'user-explicit', 'verified', 'active', '2026-10-17T05:45:30Z', 3)
  ins.run('qa', '', 'Где стоит сервер', 'где стоит сервер', 'В Москве', 'model', 'unverified', 'superseded', null, 0)
  ins.run('note', 'кофе', '', '', 'Капучино без сахара', 'extracted', 'unverified', 'active', null, 0)
  d.close()
}

/** The schema of a file, as SQLite holds it: every object and the version. */
function schemaOf(file) {
  const d = new DatabaseSync(file, { readOnly: true })
  try {
    return {
      version: d.prepare('PRAGMA user_version').get().user_version,
      objects: d.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map((r) => ({ ...r })),
      rows: d.prepare('SELECT * FROM knowledge ORDER BY id').all().map((r) => ({ ...r })),
    }
  } finally {
    d.close()
  }
}
const backups = (folder) => readdirSync(folder).filter((f) => f.includes('.bak'))

test('11. opening a schema-1 file never migrates it: compatibility mode, the schema untouched, no backup written', () => {
  kb.close()
  const old = mkdtempSync(join(tmpdir(), 'jarvis-v1-'))
  try {
    makeV1(old)
    const file = join(old, 'knowledge.db')
    const before = schemaOf(file)
    kb = openKnowledge({ dir: old, now: tick })
    assert.equal(kb.schemaVersion, 1)
    assert.equal(kb.needsMigration, true)
    // Everything schema 1 could do still works.
    assert.equal(decide(kb, 'Где стоит сервер').id, 1)
    assert.equal(decide(kb, 'Где стоит сервер', { project: 'jarvis' }).id, 1)
    assert.equal(decide(kb, 'Где стоит сервер', { project: 'yug-transfer' }).reason, 'unknown', 'a schema-1 record is JARVIS’s only')
    assert.deepEqual(kb.search('капучино').map((r) => r.id), [3])
    assert.equal(kb.get(1).project, 'jarvis')
    assert.equal(notesFor(kb, 'Где стоит сервер', { project: 'jarvis' }).notes.length, 1)
    const added = kb.add({ kind: 'fact', question: 'Сколько ядер', answer: 'Четыре', provenance: 'model' })
    assert.equal(kb.confirm(added.id).verified, true)
    assert.equal(kb.update(added.id, { answer: 'Восемь', provenance: 'user-explicit' }).answer, 'Восемь')
    assert.equal(kb.remove(added.id), true)
    assert.deepEqual(kb.stats(), { total: 3, verified: 1, unverified: 1, superseded: 1, retired: 0 })
    // What needs schema 2 says so, and changes nothing.
    for (const fn of [
      () => kb.add({ kind: 'rule', answer: 'правило', provenance: 'user-explicit' }),
      () => kb.add({ answer: 'заказы', provenance: 'user-explicit', project: 'yug-transfer' }),
      () => kb.update(1, { kind: 'decision' }),
      () => kb.retire(1, 'устарело'),
      () => kb.setReview(1, '2027-01-01'),
      () => kb.stale(),
      () => createMemory(kb),
    ]) assert.throws(fn, { code: 'needs-migration' })
    kb.close()
    const after = schemaOf(file)
    assert.equal(after.version, 1)
    assert.deepEqual(after.objects, before.objects, 'no table, index or trigger changed')
    assert.deepEqual(after.rows, before.rows, 'the records are as they were')
    assert.deepEqual(backups(old), [])
    // Recall over the knowledge alone still works on it (the memory parts need schema 2).
    kb = openKnowledge({ dir: old, now: tick })
    assert.deepEqual(recall({ kb }, 'где стоит сервер').used.knowledge, [1])
  } finally {
    kb.close()
    rmSync(old, { recursive: true, force: true })
    open()
  }
})

/** Start the real bridge (no Claude: DRY mode) on a schema-1 file, ask the knowledge route once, stop it. */
async function bridgeOn(dir, extraEnv) {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-home-'))
  const child = spawn(process.execPath, ['bridge/server.mjs'], {
    cwd: join(import.meta.dirname, '..'),
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LOCALAPPDATA: home, HOME: home, USERPROFILE: home,
      JARVIS_DEV_ACCESS: '1', JARVIS_BRIDGE_PORT: '0', JARVIS_DRY_ASK: '1', JARVIS_KB_DIR: dir, ...extraEnv,
    },
  })
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  try {
    const t0 = Date.now()
    let ready
    while (!(ready = /bridge listening on ws:\/\/127\.0\.0\.1:(\d+)\r?\n/.exec(log))) {
      if (Date.now() - t0 > 30_000 || child.exitCode !== null) throw new Error(`bridge did not start:\n${log}`)
      await new Promise((r) => setTimeout(r, 100))
    }
    const res = await fetch(`http://127.0.0.1:${ready[1]}/knowledge/answer`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Где стоит сервер' }),
    })
    return { answer: await res.json(), log }
  } finally {
    child.kill()
    await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)))
    rmSync(home, { recursive: true, force: true })
  }
}

test('11. starting the real bridge on a schema-1 file — memory flag off or on — does not migrate it', { timeout: 120_000 }, async () => {
  const old = mkdtempSync(join(tmpdir(), 'jarvis-v1-'))
  try {
    makeV1(old)
    const file = join(old, 'knowledge.db')
    const before = schemaOf(file)
    for (const env of [{}, { JARVIS_MEMORY: '0' }, { JARVIS_MEMORY: '1' }]) {
      const { answer, log } = await bridgeOn(old, env)
      assert.equal(answer.hit, true, JSON.stringify(env))
      assert.equal(answer.answer, 'В Амстердаме')
      assert.match(log, /\[knowledge\] ready \(schema 1, compatibility mode: not migrated\)/)
      assert.doesNotMatch(log, /schema 1 → [23]/)
      if (env.JARVIS_MEMORY === '1') assert.match(log, /\[memory\] unavailable, running without it — .*schema 1/)
      else assert.doesNotMatch(log, /\[memory\]/)
      const after = schemaOf(file)
      assert.equal(after.version, 1, JSON.stringify(env))
      assert.deepEqual(after.objects, before.objects)
      assert.deepEqual(backups(old), [])
    }
  } finally {
    rmSync(old, { recursive: true, force: true })
  }
})

test('11. the CLIs do not migrate either: kb.mjs and memory.mjs on a schema-1 file', { timeout: 60_000 }, () => {
  const old = mkdtempSync(join(tmpdir(), 'jarvis-v1-'))
  try {
    makeV1(old)
    const file = join(old, 'knowledge.db')
    const before = schemaOf(file)
    const run = (script, args) =>
      spawnSync(process.execPath, [script, ...args], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, JARVIS_KB_DIR: old }, encoding: 'utf8' })
    assert.match(run('scripts/kb.mjs', ['stats']).stdout, /всего 3/)
    assert.match(run('scripts/kb.mjs', ['search', 'капучино']).stdout, /Капучино/)
    const st = run('scripts/memory.mjs', ['status'])
    assert.match(st.stdout, /схема 1 .*режим совместимости, нужна явная миграция/)
    const tasks = run('scripts/memory.mjs', ['tasks'])
    assert.equal(tasks.status, 4)
    assert.match(tasks.stderr, /схеме 1.*после явной миграции/)
    // migrate itself refuses without a person at a terminal (spawnSync gives it pipes).
    const m = run('scripts/memory.mjs', ['migrate', '--dir', old])
    assert.equal(m.status, 3)
    const after = schemaOf(file)
    assert.equal(after.version, 1)
    assert.deepEqual(after.objects, before.objects)
    assert.deepEqual(backups(old), [])
  } finally {
    rmSync(old, { recursive: true, force: true })
  }
})

test('11. explicit migration: checked first, a verified backup, every record kept with its id, the index intact', () => {
  kb.close()
  const old = mkdtempSync(join(tmpdir(), 'jarvis-v1-'))
  try {
    makeV1(old)
    const v1 = schemaOf(join(old, 'knowledge.db'))
    const r = migrateKnowledge({ dir: old, now: tick })
    assert.equal(r.status, 'migrated')
    assert.deepEqual([r.from, r.to, r.records], [1, 3, 3])
    assert.ok(existsSync(r.backup))
    if (process.platform !== 'win32') assert.equal(statSync(r.backup).mode & 0o777, 0o600)
    // The backup is the schema-1 file, record for record.
    const copy = schemaOf(r.backup)
    assert.equal(copy.version, 1)
    assert.deepEqual(copy.rows, v1.rows)
    kb = openKnowledge({ dir: old, now: tick })
    mem = createMemory(kb, { now: tick })
    const db = kb[DB]
    assert.equal(kb.schemaVersion, 3)
    assert.equal(kb.needsMigration, false)
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    db.prepare("INSERT INTO knowledge_fts (knowledge_fts) VALUES ('integrity-check')").run()
    for (const row of v1.rows) {
      const e = kb.get(row.id)
      assert.deepEqual([e.answer, e.question, e.provenance, e.confidence, e.status, e.hits, e.createdAt, e.confirmedAt, e.project],
        [row.answer, row.question, row.provenance, row.confidence, row.status, row.hits, row.created_at, row.confirmed_at, 'jarvis'])
    }
    assert.equal(decide(kb, 'Где стоит сервер').id, 1)
    assert.deepEqual(kb.search('капучино').map((x) => x.id), [3])
    assert.equal(kb.add({ kind: 'rule', answer: 'новое правило', provenance: 'user-explicit' }).id, 4)
    assert.ok(mem.tasks.start({ project: 'jarvis', goal: 'после миграции' }).id)
  } finally {
    kb.close()
    rmSync(old, { recursive: true, force: true })
    open()
  }
})

test('11. running the migration again does nothing: no second backup, the data byte-for-byte the same', () => {
  const old = mkdtempSync(join(tmpdir(), 'jarvis-v1-'))
  try {
    makeV1(old)
    migrateKnowledge({ dir: old, now: tick })
    const once = schemaOf(join(old, 'knowledge.db'))
    const again = migrateKnowledge({ dir: old, now: tick })
    assert.deepEqual(again, { status: 'already', from: 3, to: 3, records: 3, backup: null })
    assert.deepEqual(schemaOf(join(old, 'knowledge.db')), once)
    assert.equal(backups(old).length, 1)
  } finally {
    rmSync(old, { recursive: true, force: true })
  }
})

test('11. a migration that cannot run leaves the file as it was: no backup possible, no file, not a knowledge base', () => {
  const old = mkdtempSync(join(tmpdir(), 'jarvis-v1-'))
  const other = mkdtempSync(join(tmpdir(), 'jarvis-x-'))
  const none = mkdtempSync(join(tmpdir(), 'jarvis-none-'))
  try {
    makeV1(old)
    const before = schemaOf(join(old, 'knowledge.db'))
    // The backup name is taken, so the backup cannot be made.
    const at = new Date(clock + 1000).toISOString().replace(/[:.]/g, '-')
    new DatabaseSync(join(old, `knowledge.db.v1-${at}.bak`)).close()
    assert.throws(() => migrateKnowledge({ dir: old, now: tick }), { code: 'backup-failed' })
    assert.deepEqual(schemaOf(join(old, 'knowledge.db')), before)
    // No file: nothing is created.
    assert.throws(() => migrateKnowledge({ dir: none, now: tick }), { code: 'not-found' })
    assert.deepEqual(readdirSync(none), [])
    // Some other SQLite file: refused.
    const d = new DatabaseSync(join(other, 'knowledge.db'))
    d.exec('CREATE TABLE notes (x)')
    d.close()
    assert.throws(() => migrateKnowledge({ dir: other, now: tick }), { code: 'not-knowledge' })
  } finally {
    for (const f of [old, other, none]) rmSync(f, { recursive: true, force: true })
  }
})

test('11. restore puts the schema-1 backup back; the replaced file is kept, not deleted; migrating again works', () => {
  kb.close()
  const old = mkdtempSync(join(tmpdir(), 'jarvis-v1-'))
  try {
    makeV1(old)
    const v1 = schemaOf(join(old, 'knowledge.db'))
    const { backup } = migrateKnowledge({ dir: old, now: tick })
    // Written after the migration: it will not be in the restored file, but it is in the replaced one.
    kb = openKnowledge({ dir: old, now: tick })
    kb.add({ kind: 'rule', answer: 'правило после миграции', provenance: 'user-explicit' })
    kb.close()
    const r = restoreKnowledge({ dir: old, backup, now: tick })
    assert.deepEqual([r.version, r.records], [1, 3])
    const restored = schemaOf(join(old, 'knowledge.db'))
    assert.equal(restored.version, 1)
    assert.deepEqual(restored.rows, v1.rows)
    assert.deepEqual(restored.objects, v1.objects)
    const kept = schemaOf(r.replaced)
    assert.equal(kept.version, 3)
    assert.ok(kept.rows.some((x) => x.answer === 'правило после миграции'))
    assert.ok(existsSync(backup), 'the backup itself stays')
    // The restored file opens in compatibility mode, and can be migrated again.
    kb = openKnowledge({ dir: old, now: tick })
    assert.equal(kb.needsMigration, true)
    assert.equal(decide(kb, 'Где стоит сервер').id, 1)
    kb.close()
    assert.equal(migrateKnowledge({ dir: old, now: tick }).status, 'migrated')
    kb = openKnowledge({ dir: old, now: tick })
    assert.equal(kb.schemaVersion, 3)
    // A damaged or missing backup is refused before anything is touched.
    kb.close()
    const now2 = schemaOf(join(old, 'knowledge.db'))
    assert.throws(() => restoreKnowledge({ dir: old, backup: join(old, 'nope.bak'), now: tick }), { code: 'not-found' })
    assert.deepEqual(schemaOf(join(old, 'knowledge.db')), now2)
    kb = openKnowledge({ dir: old, now: tick })
  } finally {
    kb.close()
    rmSync(old, { recursive: true, force: true })
    open()
  }
})

/** The knowledge module as it is in production (3e6c689), loaded from git — null where git is not there. */
async function productionKnowledge() {
  const r = spawnSync('git', ['show', '3e6c689:bridge/knowledge.mjs'], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' })
  if (r.status !== 0) return null
  const where = mkdtempSync(join(tmpdir(), 'jarvis-prod-code-'))
  const computer = pathToFileURL(join(import.meta.dirname, '..', 'bridge', 'computer.mjs')).href
  writeFileSync(join(where, 'knowledge.mjs'), r.stdout.replace("from './computer.mjs'", `from '${computer}'`))
  return { mod: await import(pathToFileURL(join(where, 'knowledge.mjs')).href), where }
}

test('11. rollback compatibility: production code refuses schema 3 safely and works again on the restored backup', async (t) => {
  const prod = await productionKnowledge()
  if (!prod) return t.skip('git with commit 3e6c689 is not available here')
  const old = mkdtempSync(join(tmpdir(), 'jarvis-v1-'))
  try {
    makeV1(old)
    const { backup } = migrateKnowledge({ dir: old, now: tick })
    assert.throws(() => prod.mod.openKnowledge({ dir: old }), { code: 'newer-schema' })
    assert.equal(schemaOf(join(old, 'knowledge.db')).version, 3, 'the refusal did not damage it')
    restoreKnowledge({ dir: old, backup, now: tick })
    const kbOld = prod.mod.openKnowledge({ dir: old })
    assert.equal(kbOld.findExact('Где стоит сервер')[0].answer, 'В Амстердаме')
    assert.equal(kbOld.stats().total, 3)
    kbOld.close()
  } finally {
    rmSync(old, { recursive: true, force: true })
    rmSync(prod.where, { recursive: true, force: true })
  }
})

test('11. rollback restores the original schema and rows for a schema-1 reader', () => {
  const old = mkdtempSync(join(tmpdir(), 'jarvis-v1-'))
  try {
    makeV1(old)
    const file = join(old, 'knowledge.db')
    const original = schemaOf(file)
    const { backup } = migrateKnowledge({ dir: old, now: tick })
    assert.equal(schemaOf(file).version, 3)
    restoreKnowledge({ dir: old, backup, now: tick })
    assert.deepEqual(schemaOf(file), original)
    const reader = new DatabaseSync(file, { readOnly: true })
    try {
      assert.equal(reader.prepare('SELECT answer FROM knowledge_fts WHERE knowledge_fts MATCH ?').get('Амстердаме').answer, 'В Амстердаме')
    } finally {
      reader.close()
    }
  } finally {
    rmSync(old, { recursive: true, force: true })
  }
})

test('11. migrate-check works on a copy and leaves the original file as it was', async () => {
  const old = mkdtempSync(join(tmpdir(), 'jarvis-v1-'))
  try {
    makeV1(old)
    const out = []
    const code = await runMemory(['migrate-check', join(old, 'knowledge.db')], { mem: null, io: { tty: false, ask: async () => '', out: (s) => out.push(s), err: (s) => out.push(s) } })
    assert.equal(code, 0, out.join('\n'))
    assert.match(out.join('\n'), /схема 1 → 3; целостность ok; индекс ok; записей 3 → 3/)
    assert.match(out.join('\n'), /повторный запуск: ничего не изменил/)
    const d = new DatabaseSync(join(old, 'knowledge.db'), { readOnly: true })
    assert.equal(d.prepare('PRAGMA user_version').get().user_version, 1)
    d.close()
    assert.equal(readdirSync(old).filter((f) => f.endsWith('.bak')).length, 0)
  } finally {
    rmSync(old, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- episodes

test('episodes keep the order of events, skip an immediate repeat, and are capped per project', () => {
  const small = createMemory(kb, { now: tick, episodesMax: 5 })
  const a = small.episodes.add({ project: 'jarvis', kind: 'request', summary: 'как дела' })
  assert.equal(small.episodes.add({ project: 'jarvis', kind: 'request', summary: 'как дела' }).id, a.id, 'a repeat within a minute is the same event')
  for (let i = 0; i < 4; i++) small.episodes.add({ project: 'jarvis', kind: 'action', summary: `шаг ${i}` })
  clock += 181 * 86_400_000
  for (let i = 4; i < 7; i++) small.episodes.add({ project: 'jarvis', kind: 'action', summary: `шаг ${i}` })
  small.episodes.add({ project: 'yug-transfer', kind: 'request', summary: 'заказы' })
  const left = small.episodes.recent({ project: 'jarvis', limit: 50 })
  assert.equal(left.length, 5)
  assert.deepEqual(left.map((e) => e.summary), ['шаг 6', 'шаг 5', 'шаг 4', 'шаг 3', a.summary])
  assert.equal(small.episodes.recent({ project: 'yug-transfer' }).length, 1, 'the cap is per project')
  assert.ok(EPISODES_MAX >= 1000)
})

test('the cap keeps young episodes and warns once per UTC day', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const small = createMemory(kb, { now: tick, episodesMax: 1 })
  const add = (summary) => small.episodes.add({ project: 'jarvis', kind: 'action', summary })
  const first = add('first')
  clock += 179 * 86_400_000
  const rest = [add('second'), add('third')]
  assert.deepEqual(small.episodes.recent().map((e) => e.id), [rest[1].id, rest[0].id, first.id])
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [
    ['[memory] episodes over cap 2, kept for the 180-day policy'],
  ])
  clock += 86_400_000
  add('fourth')
  assert.equal(warn.mock.callCount(), 2)
})

test('the cap honours a longer retention period', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const small = createMemory(kb, { now: tick, episodesMax: 1, retentionDays: 200 })
  const add = (summary) => small.episodes.add({ project: 'jarvis', kind: 'action', summary })
  const first = add('first')
  clock += 181 * 86_400_000
  add('second')
  assert.ok(small.episodes.recent().some((e) => e.id === first.id))
  assert.deepEqual(warn.mock.calls[0].arguments, ['[memory] episodes over cap 2, kept for the 200-day policy'])
  clock += 20 * 86_400_000
  add('third')
  assert.ok(!small.episodes.recent().some((e) => e.id === first.id))
})

test('the cap evicts old analysed requests before newer history and keeps references', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const project = 'jarvis'
  const add = (kind, summary, extra) => mem.episodes.add({ project, kind, summary, ...extra })
  const pending = add('request', 'Запрос без анализа')
  const task = mem.tasks.start({ project, goal: 'Проверить состояние моста' })
  const taskEpisode = add('action', 'Проверка логов', { taskId: task.id })
  const lesson = mem.lessons.record({ project, problem: 'Ошибка соединения' })
  const lessonEpisode = add('error', lesson.problem, { signature: lesson.signature })
  assert.equal(propose(mem, 'Запомни, что я люблю капучино', { project }).action, 'candidate')
  const feedback = mem.episodes.recent({ kind: 'feedback', limit: 1 })[0]
  const autolearn = createAutoLearner({ mem })
  const taskRequest = mem.episodes.forTask(task.id)[0]
  autolearn.enqueue({ project, text: taskRequest.summary })
  await autolearn.drain()
  const taskMark = mem.episodes.recent({ kind: 'status', limit: 1 })[0]
  const analysed = add('request', 'Какая погода в Сочи?')
  autolearn.enqueue({ project, text: analysed.summary })
  await autolearn.drain()
  const mark = mem.episodes.recent({ kind: 'status', limit: 1 })[0]
  const newer = add('action', 'Более новое действие')

  clock += 201 * 86_400_000
  const small = createMemory(kb, { now: tick, episodesMax: mem.episodes.recent().length, retentionDays: 200 })
  const fresh = small.episodes.add({ project, kind: 'action', summary: 'Новое действие' })
  const ids = small.episodes.recent().map((e) => e.id)
  assert.ok(!ids.includes(analysed.id))
  for (const e of [pending, taskRequest, taskEpisode, lessonEpisode, feedback, taskMark, mark, newer, fresh]) assert.ok(ids.includes(e.id))
  small.episodes.add({ project, kind: 'action', summary: 'Ещё одно действие' })
  const remaining = small.episodes.recent().map((e) => e.id)
  assert.ok(!remaining.includes(mark.id), 'the orphan mark is older than the next action')
  assert.ok(remaining.includes(taskMark.id), 'a surviving request keeps its mark')
  assert.ok(remaining.includes(newer.id))
  assert.equal(warn.mock.callCount(), 0)
})

test('retention prunes only old eligible history and leaves durable records intact', async () => {
  const project = 'jarvis'
  const add = (kind, summary, extra) => mem.episodes.add({ project, kind, summary, ...extra })
  const autolearn = createAutoLearner({ mem })
  const analysed = add('request', 'Какая погода в Сочи?')
  const task = mem.tasks.start({ project, goal: 'Проверить состояние моста' })
  const taskRequest = mem.episodes.forTask(task.id)[0]
  const taskEpisode = add('action', 'Проверка логов', { taskId: task.id })
  for (const e of [analysed, taskRequest]) autolearn.enqueue({ project, text: e.summary })
  await autolearn.drain()
  const pending = add('request', 'Откуда отправляется автобус?')
  const lesson = mem.lessons.record({ project, problem: 'Ошибка соединения' })
  const lessonEpisode = add('error', lesson.problem, { signature: lesson.signature })
  const skill = mem.skills.add({ project, lessonId: lesson.id, name: 'Проверка связи', appliesWhen: 'Нет связи', steps: ['Проверить логи'], provenance: 'user-confirmed' })
  kb.add({ project, kind: 'rule', answer: 'Проверять логи перед перезапуском', provenance: 'user-explicit' })
  const candidate = propose(mem, 'Запомни, что я люблю капучино', { project })
  assert.equal(candidate.action, 'candidate')
  const feedback = mem.episodes.recent({ kind: 'feedback', limit: 1 })[0]
  const kept = add('action', 'Решение владельца')
  const tables = ['knowledge', 'lessons', 'skills']
  const durable = () => tables.map((table) => kb[DB].prepare(`SELECT * FROM ${table} ORDER BY id`).all())
  const before = durable()
  assert.equal(mem.skills.get(skill.id).lessonId, lesson.id)

  clock += 181 * 86_400_000
  const recent = add('request', 'Свежий вопрос')
  const report = mem.episodes.prune({ analyze: (e) => e.id === kept.id ? 'keep' : undefined })
  assert.deepEqual(report, { deleted: 2, kept: { unanalysed: 1, referenced: 5, analyzer: 1 }, pending: [pending.id] })
  const ids = mem.episodes.recent().map((e) => e.id)
  assert.ok(!ids.includes(analysed.id))
  for (const e of [pending, taskRequest, taskEpisode, lessonEpisode, feedback, kept, recent]) assert.ok(ids.includes(e.id))
  assert.deepEqual(durable(), before)
  assert.deepEqual(mem.episodes.prune().pending, [pending.id], 'the retained task request still has its mark')
})

test('daily retention queues old requests before pruning and can prune them once autolearn finishes', async () => {
  const project = 'jarvis'
  const request = mem.episodes.add({ project, kind: 'request', summary: 'Какая погода в Сочи?' })
  clock += 181 * 86_400_000
  const autolearn = createAutoLearner({ mem })
  const log = []
  const report = retention(mem, { autolearn, log: (line) => log.push(line) })
  assert.deepEqual(report.pending, [request.id])
  assert.equal(autolearn.status().queued, 1)
  assert.match(log[0], /pending 1/)
  await autolearn.drain()
  assert.equal(retention(mem, { autolearn }).deleted, 1)
  assert.deepEqual(mem.episodes.recent({ kind: 'request' }), [])

  clock += 181 * 86_400_000
  assert.equal(retention(mem, { autolearn }).deleted, 1, 'the orphan mark ages out too')
  const repeat = mem.episodes.add({ project, kind: 'request', summary: request.summary })
  clock += 181 * 86_400_000
  assert.deepEqual(retention(mem, { autolearn }).pending, [repeat.id])
  await autolearn.drain()
  assert.equal(retention(mem, { autolearn }).deleted, 1, 'an earlier run in the same process does not block re-analysis')
})

test('admin prune accepts a numeric age and reports retained history', async () => {
  const request = mem.episodes.add({ project: 'jarvis', kind: 'request', summary: 'Старый вопрос' })
  mem.episodes.add({ project: 'jarvis', kind: 'action', summary: 'Старое действие' })
  clock += 2 * 86_400_000
  const t = io(['да'])
  assert.equal(await runMemory(['prune', '--days', '1'], { mem, io: t.io }), 0)
  assert.match(t.out.join('\n'), /Удалено эпизодов: 1/)
  assert.match(t.out.join('\n'), new RegExp(`Ожидают анализа: ${request.id}`))
})

test('similar past episodes are found by another phrasing', () => {
  mem.episodes.add({ project: 'jarvis', kind: 'error', summary: 'Мост не отвечает после перезапуска сервера' })
  mem.episodes.add({ project: 'jarvis', kind: 'request', summary: 'Какая погода в Сочи' })
  const found = mem.episodes.similar('почему мост не ответил после перезапуска?', { project: 'jarvis' })
  assert.equal(found.length, 1)
  assert.match(found[0].summary, /Мост не отвечает/)
})

test('secrets do not reach the memory: blanked in episodes and tasks, refused in knowledge, lessons and skills', () => {
  const token = 'sk-ant-api03-' + 'A'.repeat(40)
  const e = mem.episodes.add({ project: 'jarvis', kind: 'request', summary: `мой ключ ${token} проверь` })
  assert.ok(!e.summary.includes(token))
  const t = mem.tasks.start({ project: 'jarvis', goal: `подключить API ключом ${token}` })
  assert.ok(!t.goal.includes(token))
  assert.equal(propose(mem, `запомни мой ключ ${token}`).reason, 'secret')
  assert.throws(() => mem.lessons.record({ project: 'jarvis', problem: `ошибка с ключом ${token}` }), { code: 'secret' })
  assert.throws(() => mem.skills.add({ project: 'jarvis', name: 'вход', appliesWhen: 'всегда', steps: [`export KEY=${token}`], provenance: 'user-explicit' }), { code: 'secret' })
  const db = kb[DB]
  for (const table of ['knowledge', 'episodes', 'tasks', 'lessons', 'skills']) {
    const dump = JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())
    assert.ok(!dump.includes(token), table)
  }
})

test('recall pairs a repeated request with its own earlier outcome and logs the episode IDs', () => {
  const question = 'Где хранится архив журнала?'
  const task = mem.tasks.start({ project: 'jarvis', goal: question })
  const [request] = mem.episodes.forTask(task.id)
  mem.episodes.add({ project: 'jarvis', kind: 'result', summary: 'Чужой результат' })
  mem.tasks.finish(task.id, 'Архив был в /var/archive')
  const outcome = mem.episodes.forTask(task.id).at(-1)
  const current = mem.tasks.start({ project: 'jarvis', goal: question })
  const [currentRequest] = mem.episodes.forTask(current.id)
  const past = [{ askedAt: request.createdAt, request: question, outcome: 'ok', answer: outcome.summary }]
  assert.deepEqual(recall(mem, question, { now: tick }).past, past)
  mem.tasks.finish(current.id, 'Ответ текущего запроса')
  const r = recall(mem, question, { now: tick, requestId: currentRequest.id })
  assert.deepEqual(r.past, past)
  assert.match(recallLog(r), new RegExp(`past=#${request.id},#${outcome.id}`))
  assert.match(formatRecall(r), /Раньше спрашивал \(история\).*Архив был/)
  assert.match(formatRecall(r, 'en'), /Previously asked \(history\).*Архив был/)
})

test('recall bounds unlinked exchanges by project, age and the next request', () => {
  const question = 'Где хранится архив журнала?'
  const exchange = (project, summary) => {
    const request = mem.episodes.add({ project, kind: 'request', summary: question })
    mem.episodes.add({ project, kind: 'result', summary })
    return request
  }
  exchange('jarvis', 'Устаревший путь')
  clock += 181 * 86_400_000
  exchange('yug-transfer', 'Путь другого проекта')
  exchange('shared', 'Путь общего проекта')
  assert.deepEqual(recall(mem, question, { now: tick }).past, [])
  const request = exchange('jarvis', 'Ответ из прошлого')
  clock += 61_000
  mem.episodes.add({ project: 'jarvis', kind: 'request', summary: question })
  mem.episodes.add({ project: 'jarvis', kind: 'request', summary: 'Как настроить микрофон?' })
  mem.episodes.add({ project: 'jarvis', kind: 'error', summary: 'Ошибка микрофона' })
  assert.deepEqual(recall(mem, question, { now: tick }).past,
    [{ askedAt: request.createdAt, request: question, outcome: 'result', answer: 'Ответ из прошлого' }])
})

test('past exchanges fit the remaining budget and yield to recalled knowledge', () => {
  const question = 'Где хранится архив журнала?'
  mem.episodes.add({ project: 'jarvis', kind: 'request', summary: question })
  mem.episodes.add({ project: 'jarvis', kind: 'feedback', summary: 'а'.repeat(300), detail: 'Уточнение пути' })
  const r = recall(mem, question, { now: tick, budget: 400 })
  assert.equal(r.past.length, 1)
  assert.ok(formatRecall(r, 'ru').split('\n')[1].length <= 400)
  assert.deepEqual(recall(mem, question, { now: tick, budget: 300 }).past, [])
  const fact = kb.add({ kind: 'fact', question, answer: 'Архив в /srv/archive', provenance: 'user-explicit', source: 'cli' })
  const known = recall(mem, question, { now: tick })
  assert.deepEqual(known.used.knowledge, [fact.id])
  assert.deepEqual(known.past, [])
})

// ---------------------------------------------------------------- lessons → skills → reuse

test('an error, its verified fix and the skill made of it come back for a similar error', () => {
  const l = mem.lessons.record({ project: 'jarvis', problem: 'Мост не стартует: отсутствует node_modules после обновления', conditions: 'после установки релиза' })
  mem.lessons.setCause(l.id, 'релиз без node_modules', { provenance: 'user-confirmed' })
  mem.lessons.setFix(l.id, 'npm ci --omit=dev в ./opt/jarvis', { provenance: 'user-confirmed', verification: 'мост поднялся', regressionTest: 'tests/bridgeEnv.test.mjs' })
  const s = mem.lessons.toSkill(l.id, { name: 'Восстановить зависимости моста', steps: ['npm ci --omit=dev', 'systemctl status jarvis-bridge'], changesWorld: true, provenance: 'user-confirmed' })
  assert.equal(s.status, 'verified')
  assert.equal(mem.lessons.get(l.id).skillId, s.id)
  const r = recall(mem, 'после обновления мост не стартует', { now: tick })
  assert.deepEqual(r.used.lessons, [l.id])
  const text = formatRecall(r)
  assert.match(text, /проверенное решение: «npm ci --omit=dev в \.\/opt\/jarvis»/)
  assert.match(text, /причина: «релиз без node_modules»/)
  assert.match(text, /проверка: «мост поднялся»/)
  assert.match(formatRecall(r, 'en'), /cause: «релиз без node_modules».*verification: «мост поднялся»/)
  assert.match(text, /не считай их разрешением на действие/)
})

test('recall filters lesson and skill candidates before ranking and logs only confirmed items in budget', () => {
  const problem = 'Мост не стартует после обновления'
  const legacy = mem.lessons.record({ problem, signature: 'legacy' })
  const verified = mem.lessons.record({ problem, signature: 'verified' })
  mem.lessons.setFix(verified.id, 'Восстановить зависимости', { provenance: 'user-confirmed', verification: 'Мост запустился' })
  const skill = mem.lessons.toSkill(verified.id, { name: 'Запуск моста после обновления', provenance: 'user-confirmed' })
  for (let i = 0; i < 10; i++) {
    const candidate = mem.lessons.record({ problem, signature: `candidate:${i}` })
    mem.lessons.setFix(candidate.id, 'Непроверенный шаг', { provenance: 'model' })
    mem.lessons.toSkill(candidate.id, { name: `${problem} (вариант ${i})`, provenance: 'model' })
  }
  const r = recall(mem, problem, { now: tick })
  assert.deepEqual(r.lessons.map((l) => l.id).sort(), [legacy.id, verified.id])
  assert.deepEqual(r.skills.map((s) => s.id), [skill.id])
  assert.deepEqual(r.used, [{ target: 'lesson', id: verified.id }, { target: 'skill', id: skill.id }])
  assert.doesNotMatch(formatRecall(r), /Непроверенный шаг/)
  assert.deepEqual(recall(mem, problem, { now: tick, budget: 0 }).used, [])
})

test('a skill from an unverified fix, or made by the model, is only a hypothesis', () => {
  const l = mem.lessons.record({ project: 'jarvis', problem: 'Медленный ответ на первый вопрос' })
  mem.lessons.setFix(l.id, 'прогревать сессию', { provenance: 'model', verification: 'вроде быстрее' })
  const s = mem.lessons.toSkill(l.id, { name: 'Прогрев сессии', provenance: 'user-confirmed' })
  assert.equal(s.status, 'hypothesis')
  assert.throws(() => mem.skills.verify(s.id, { provenance: 'model' }), { code: 'not-user' })
  assert.equal(mem.skills.verify(s.id, { provenance: 'user-confirmed' }).status, 'verified')
})

test('a repeated error is caught by the analysis; after a verified fix its return is flagged', () => {
  for (let i = 0; i < 3; i++) {
    clock += 120_000
    mem.episodes.add({ project: 'jarvis', kind: 'error', summary: 'turn:error_during_execution:403', signature: 'turn:error_during_execution:403' })
  }
  let p = analyze(mem)
  assert.ok(p.some((x) => x.type === 'repeated-error' && /повторилась 3 раз/.test(x.problem)))
  const l = mem.lessons.record({ project: 'jarvis', problem: 'Сервер Claude отклоняет запрос 403', signature: 'turn:error_during_execution:403' })
  mem.lessons.setFix(l.id, 'переподключить VPN', { provenance: 'user-confirmed', verification: 'ответ пришёл' })
  p = analyze(mem)
  assert.ok(!p.some((x) => x.type === 'repeated-error'))
  assert.ok(p.some((x) => x.type === 'no-regression-test'))
  clock += 120_000
  mem.episodes.add({ project: 'jarvis', kind: 'error', summary: 'turn:error_during_execution:403', signature: 'turn:error_during_execution:403' })
  p = analyze(mem)
  const back = p.find((x) => x.type === 'fix-did-not-hold')
  assert.ok(back)
  for (const k of ['problem', 'evidence', 'change', 'effect', 'risk', 'check', 'rollback']) assert.ok(back[k], k)
})

test('analysis proposes knowledge for a question asked again and again, and flags stale records; it changes nothing', () => {
  for (let i = 0; i < 3; i++) {
    clock += 3_600_000
    mem.episodes.add({ project: 'jarvis', kind: 'request', summary: 'какой пароль от гостевого вайфая' })
  }
  kb.add({ question: 'Курс доллара', answer: '95', provenance: 'user-explicit', expiresAt: new Date(clock - 1).toISOString() })
  const before = JSON.stringify(kb[DB].prepare('SELECT * FROM knowledge').all())
  const p = analyze(mem)
  assert.ok(p.some((x) => x.type === 'missing-knowledge'))
  assert.ok(p.some((x) => x.type === 'stale-knowledge' && x.evidence.some((e) => /expired/.test(e))))
  assert.equal(JSON.stringify(kb[DB].prepare('SELECT * FROM knowledge').all()), before)
})

// ---------------------------------------------------------------- record #1 (a copy of its content, never the production row)

/** The production record #1, field for field (2026-10-17, added on the user's written instruction). */
const RECORD_1 = { kind: 'fact', topic: 'JARVIS', question: 'Как зовут нашего голосового помощника?', answer: 'Юг-Трансфер', provenance: 'user-explicit', source: 'chat' }

test('record #1: the exact question and a close paraphrase recall it', () => {
  const r1 = kb.add(RECORD_1)
  assert.deepEqual(recall(mem, 'Как зовут нашего голосового помощника?', { now: tick }).used.knowledge, [r1.id])
  assert.deepEqual(recall(mem, 'как зовут голосового помощника', { now: tick }).used.knowledge, [r1.id])
  assert.equal(decide(kb, 'Как зовут нашего голосового помощника?').id, r1.id, 'the direct answer is as in production')
})

test('record #1: unrelated questions that share a word with it do not recall it', () => {
  kb.add(RECORD_1)
  for (const q of ['как зовут директора', 'как тебя зовут', 'как зовут кошку соседа', 'помощник по дому нужен?']) {
    assert.deepEqual(recall(mem, q, { now: tick }).used.knowledge, [], q)
  }
})

test('record #1: the reverse share matters — every word of the question in the record is not enough', () => {
  const r1 = kb.add(RECORD_1)
  // «зовут» is the whole of this question and is in the record: 100 % one way, a third the other.
  assert.equal(overlap(stems('как зовут'), RECORD_1.question), 1)
  assert.ok(overlap(stems(RECORD_1.question), 'как зовут') < 0.5)
  assert.deepEqual(recall(mem, 'как зовут', { now: tick }).used.knowledge, [])
  // Two of its three content words: enough.
  assert.deepEqual(recall(mem, 'имя голосового помощника', { now: tick }).used.knowledge, [r1.id])
})

test('record #1: nothing relevant is an empty recall and no note at all — no invented fact', () => {
  kb.add(RECORD_1)
  const r = recall(mem, 'расскажи анекдот про программистов', { now: tick })
  // Stage 3 C reports prompt usage as target/id pairs.
  assert.deepEqual(r.used, [])
  assert.equal(formatRecall(r), null)
  assert.equal(decide(kb, 'расскажи анекдот про программистов').reason, 'unknown')
})

test('record #1: recall reads it and leaves it exactly as it was', () => {
  const r1 = kb.add(RECORD_1)
  const before = JSON.stringify(kb[DB].prepare('SELECT * FROM knowledge WHERE id = ?').get(r1.id))
  for (const q of ['Как зовут нашего голосового помощника?', 'как зовут директора', 'как зовут']) recall(mem, q, { now: tick })
  assert.equal(JSON.stringify(kb[DB].prepare('SELECT * FROM knowledge WHERE id = ?').get(r1.id)), before)
})

// ---------------------------------------------------------------- the admin

const io = (answers = [], tty = true) => {
  const out = []
  return { out, io: { tty, ask: async () => answers.shift() ?? '', out: (s) => out.push(s), err: (s) => out.push(s) } }
}

test('admin: verifying, retiring and deleting need a person at a terminal; reading and progress do not', async () => {
  const l = mem.lessons.record({ project: 'jarvis', problem: 'Тестовая ошибка' })
  for (const cmd of [['lesson-fix', String(l.id)], ['skill-verify', '1'], ['retire', '1'], ['lesson-delete', String(l.id)], ['prune']]) {
    const t = io([], false)
    assert.equal(await runMemory(cmd, { mem, io: t.io }), 3, cmd[0])
  }
  assert.equal(mem.lessons.get(l.id).fixStatus, 'none')
  const t = io([], false)
  assert.equal(await runMemory(['task-start', 'Проверить', 'логи'], { mem, io: t.io }), 0)
  assert.equal(await runMemory(['tasks'], { mem, io: t.io }), 0)
  assert.equal(await runMemory(['status'], { mem, io: t.io }), 0)
  assert.match(t.out.join('\n'), /Проверить логи/)
  assert.match(t.out.join('\n'), /схема 3/)
})

test('admin: a fix is verified only when the person gives the check and says yes', async () => {
  const l = mem.lessons.record({ project: 'jarvis', problem: 'Тестовая ошибка' })
  const a = io(['перезапуск', '', ''])
  await runMemory(['lesson-fix', String(l.id)], { mem, io: a.io })
  assert.equal(mem.lessons.get(l.id).fixStatus, 'hypothesis')
  const b = io(['перезапуск', 'ошибка ушла', 'tests/x.test.mjs', 'да'])
  await runMemory(['lesson-fix', String(l.id)], { mem, io: b.io })
  assert.equal(mem.lessons.get(l.id).fixStatus, 'verified')
  assert.equal(mem.lessons.get(l.id).regressionTest, 'tests/x.test.mjs')
})

test('admin: recall shows what would be passed on, and says so when nothing would', async () => {
  kb.add({ question: 'Какой кофе я люблю', answer: 'Капучино', provenance: 'user-explicit' })
  const t = io([], false)
  await runMemory(['recall', 'какой', 'кофе', 'я', 'люблю'], { mem, io: t.io })
  await runMemory(['recall', 'расскажи', 'анекдот'], { mem, io: t.io })
  assert.match(t.out.join('\n'), /Капучино/)
  assert.match(t.out.join('\n'), /Ничего не будет передано/)
})

test('the cap and the pruning share the window the memory was created with (codex review j-20261206-c040d3)', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { openKnowledge } = await import('../bridge/knowledge.mjs')
  const { createMemory, retention } = await import('../bridge/memory.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'win-'))
  const kb = openKnowledge({ dir })
  try {
    let t = Date.parse('2026-01-01T00:00:00Z')
    const mem = createMemory(kb, { retentionDays: 30, now: () => new Date(t) })
    assert.equal(mem.retentionDays, 30)
    mem.episodes.add({ project: 'jarvis', kind: 'result', summary: 'старый результат', outcome: 'ok' })
    t += 60 * 86_400_000
    // retention() with no days uses the memory's own 30 days: the 60-day-old result goes.
    assert.equal(retention(mem).deleted, 1)
  } finally {
    kb.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
})
