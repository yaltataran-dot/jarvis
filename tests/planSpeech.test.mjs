import { test } from 'node:test'
import assert from 'node:assert/strict'
import { graphStatus, planDetails, planIntent, planOffer, reasonText, runCode } from '../bridge/planSpeech.mjs'

const plan = { nodes: [
  { id: 'a', goal: 'Собрать три главных риска автоматизации.', executor: 'qwen', deps: [] },
  { id: 'b', goal: 'Предложить способ защиты для каждого риска', executor: 'codex', deps: ['a'], verify: true },
  { id: 'c', goal: 'Свести всё в один текст', executor: 'gpt', deps: ['a', 'b'] }], cost: { qwen: 2, codex: 2, gpt: 2 } }

test('the offer says the steps and the way to start, and names no helper or route', () => {
  const t = planOffer(plan)
  assert.match(t, /План из 3 шагов\. 1\. Собрать три главных риска автоматизации\. 2\./)
  assert.match(t, /запускай план/)
  assert.match(planOffer(plan, 47), /«запускай план» и номер 47/)
  assert.doesNotMatch(t, /qwen|codex|gpt|GPT|Qwen|Codex|executor|маршрут/i)
  assert.match(planOffer({ nodes: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, goal: `шаг ${i}` })) }), /И ещё 3 шага\./)
})

test('details name who does what only when asked', () => {
  const d = planDetails(plan)
  assert.match(d, /Шаг 2: .*Codex, после шага 1, с независимой проверкой/)
  assert.match(d, /Запасено попыток: Qwen: до 2, Codex: до 2, GPT: до 2\./)
})

test('status wording: progress, pause, done, partial; internal codes never spoken', () => {
  const g = (status, states) => ({ status, nodes: states.map((s, i) => ({ id: `n${i}`, goal: `Шаг номер ${i + 1}`, state: s[0], reason: s[1] })) })
  assert.match(graphStatus(g('running', [['done'], ['running'], ['pending']])), /готово 1 из 3 шагов\. Сейчас: Шаг номер 2/)
  assert.match(graphStatus(g('paused', [['done'], ['pending']])), /приостановлен.*продолжай план/)
  assert.match(graphStatus(g('done', [['done'], ['done']]), true), /План выполнен: 2 из 2 шагов\. Подробный результат в панели документов/)
  assert.doesNotMatch(graphStatus(g('done', [['done'], ['done']])), /панели/) // never claims a document that was not written
  const partial = graphStatus(g('partial', [['done'], ['failed', 'verify-failed'], ['skipped', 'dependency-failed']]))
  assert.match(partial, /частично: 1 из 3 шагов\. Остановилось: Шаг номер 2 — результат не прошёл проверку/)
  assert.doesNotMatch(partial, /verify-|dependency-/)
  assert.equal(reasonText('something-new'), 'шаг не выполнен')
})

test('starting a plan needs an explicit phrase; a bare yes (TV, strangers) never starts it', () => {
  for (const ok of ['запускай план', 'Джарвис, запускай план!', 'да, запускай план', 'подтверждаю план', 'запусти этот план пожалуйста']) assert.equal(planIntent(ok), 'run', ok)
  for (const weak of ['да', 'Да!', 'давай', 'ок', 'подтверждаю', 'согласен']) assert.equal(planIntent(weak), 'weak-yes', weak)
  for (const none of ['запускай', 'запусти машину', 'запускай план или нет?', 'план хороший, запускай план завтра вечером после обеда обязательно и без лишних вопросов пожалуйста сегодня никак нельзя']) assert.notEqual(planIntent(none), 'run', none)
})

test('safe commands: reject, cancel, pause, resume, status, details, urgent', () => {
  const cases = { 'отмени план': 'cancel', // with an offer pending the bridge reads «cancel» as a refusal; with a running graph as its cancellation
    'не запускай': 'reject', 'нет': 'reject', 'остановь план': 'cancel', 'отмени задание': 'cancel', 'приостанови': 'pause', 'поставь на паузу': 'pause', 'продолжай план': 'resume', 'возобнови': 'resume', 'как дела с планом': 'status', 'статус плана': 'status', 'покажи детали': 'details', 'кто это делает': 'details', 'сделай срочно': 'urgent' }
  for (const [text, intent] of Object.entries(cases)) assert.equal(planIntent(text), intent, text)
  assert.equal(planIntent(null), null)
  assert.equal(planIntent('x'.repeat(200)), null)
})

test('a step goal that names a helper is never read aloud with the name', () => {
  assert.doesNotMatch(planOffer({ nodes: [{ goal: 'Проверить ответ Codex и GPT' }] }), /codex|gpt/i)
  assert.doesNotMatch(graphStatus({ status: 'partial', nodes: [{ goal: 'Спросить Qwen', state: 'failed', reason: 'verify-failed' }] }), /qwen/i)
})

test('the spoken number: digits or words, two digits, nothing else', () => {
  const cases = { 'запускай план 47': 47, 'запускай план номер 47': 47, 'запускай план сорок семь': 47, 'запусти план двадцать': 20, 'запускай план четырнадцать': 14, 'запускай план 4 7': 47, 'запускай план': null, 'запускай план 470': null, 'запускай план семь': null }
  for (const [text, code] of Object.entries(cases)) assert.equal(runCode(text), code, text)
})

test('helper names in any case form and internal paths never reach speech', () => {
  const say = planOffer({ nodes: [{ goal: 'Попросить Клода и Дота проверить /api/graphs и /var/lib/x' }] }) + graphStatus({ status: 'partial', nodes: [{ goal: 'Спросить у Кодекса', state: 'failed', reason: 'verify-failed' }] })
  assert.doesNotMatch(say, /клод|дот|кодекс|\/api|\/var/i)
})
