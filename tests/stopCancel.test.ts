import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CANCEL_WORD, STOP_ONLY } from '../src/lib/stopWords'

// Owner TZ 06.12.2026: «Стоп», «Замолчи», «Хватит», «Тихо» end the speech, not the task; only «отмена» cancels it.
test('the four stop words are stops that do not cancel the task', () => {
  for (const said of ['Стоп', 'Замолчи', 'Хватит', 'Тихо', 'стоп, сэр', 'хватит пожалуйста']) {
    assert.ok(STOP_ONLY.test(said), said)
    assert.equal(CANCEL_WORD.test(said), false, said)
  }
})

test('«отмена / отмени / отбой» cancel the task', () => {
  for (const said of ['Отмена', 'отмени', 'отбой', 'стоп, отмена']) {
    assert.ok(STOP_ONLY.test(said), said)
    assert.ok(CANCEL_WORD.test(said), said)
  }
})

import { createFloor, type FloorSpeaker } from '../src/lib/floor.ts'

// Live check 07.12.2026: «спасибо стоп» went to the model as a new question and cut the answer in flight.
test('«спасибо, стоп» is a stop, not a question', () => {
  for (const said of ['спасибо стоп', 'спасибо, хватит', 'стоп, спасибо', 'благодарю, тихо']) assert.ok(STOP_ONLY.test(said), said)
  assert.equal(STOP_ONLY.test('спасибо'), false, 'thanks alone is not a stop')
})

// What App.tsx does on a barge-in while a turn is working: floor.silence (voice off, the turn and its tools go on);
// only «отмена» calls floor.supersede, which interrupts the bridge's turn.
test('a stop silences the voice without interrupting the work in flight; «отмена» interrupts it', async () => {
  let interrupts = 0
  let cancelled = 0
  const floor = createFloor<FloorSpeaker>({ interrupt: () => { interrupts++ } })
  const turn = floor.begin('test')
  let release!: () => void
  const working = turn.ask(() => new Promise<string>((ok) => { release = () => ok('результат задачи') }))
  const spk = turn.speaker(() => ({ push: () => {}, say: () => {}, end: async () => {}, cancel: () => { cancelled++ }, level: () => 0 }) as unknown as FloorSpeaker)
  spk.say('Длинный ответ…')
  floor.silence('barge-in')                       // «стоп»
  assert.equal(cancelled, 1, 'the voice stopped')
  assert.equal(interrupts, 0, 'the task was not interrupted')
  assert.equal(floor.asking(), true)
  release()
  assert.equal(await working, 'результат задачи', 'the work finished and its result arrived')
  const next = floor.begin('test')
  void next.ask(() => new Promise(() => {}))
  floor.supersede('cancel')                       // «отмена»
  assert.equal(interrupts, 1, '«отмена» interrupts the turn')
})
