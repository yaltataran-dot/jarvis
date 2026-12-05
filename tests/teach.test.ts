import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { HEARD_MS, OFFER_MS, SAY, classifyAnswer, createTeach, detectCorrection } from '../src/lib/teach.ts'
import { routePhrase } from '../src/lib/turnRoute.ts'
import { isOpenProject } from '../src/lib/projectOpen.ts'
import { parseCommand } from '../src/lib/intents.ts'

const YUG = { intent: 'open-project', project: 'yug-transfer' }
const HEARD = 'открой проект ю в трансфер сайт'
const FIX = 'Нет, я сказал: открой проект Юг-Трансфер'

let clock = 1_000_000
const now = () => clock
const fresh = () => {
  clock = 1_000_000
  return createTeach({ now })
}
/** The page heard HEARD, it went to the model, the user corrects it. */
const offered = () => {
  const t = fresh()
  t.noteHeard(HEARD)
  const s = t.step(FIX)
  assert.equal(s.kind, 'offer')
  return t
}

test('a correction is read by the catalogue; the offer says what was understood and asks', () => {
  const t = fresh()
  t.noteHeard(HEARD)
  const s = t.step(FIX)
  assert.equal(s.kind, 'offer')
  if (s.kind !== 'offer') return
  assert.deepEqual(s.offer.command, YUG)
  assert.equal(s.offer.heard, HEARD)
  assert.match(s.say, /Понял: «открой проект Юг-Трансфер»\. Запомнить, что вы так говорите\? Скажите «да» или «нет»\./)
  assert.equal(s.offer.expiresAt, clock + OFFER_MS)
  assert.deepEqual(t.pending(), s.offer)
})

test('the forms of a correction', () => {
  for (const said of [
    'Нет, я сказал: открой проект Юг-Трансфер',
    'нет я сказал открой проект юг трансфер',
    'Не так, я сказал открой проект Юг-Трансфер',
    'Неправильно. Я имел в виду: открой проект Юг-Трансфер',
    'Я сказал открой проект Юг-Трансфер',
    'Нет, открой проект Юг-Трансфер',
    'Имелось в виду открой проект юг-трансфер',
    'Джарвис, нет, я сказал открой проект Юг-Трансфер',
  ]) {
    assert.equal(detectCorrection(said) !== null, true, said)
    const t = fresh()
    t.noteHeard(HEARD)
    assert.equal(t.step(said).kind, 'offer', said)
  }
  for (const said of ['открой проект Юг-Трансфер', 'нет', 'нет, спасибо', 'я сказал', 'Нет, я сказал: открой блокнот', 'Нет, я сказал: какая погода']) {
    const t = fresh()
    t.noteHeard(HEARD)
    assert.equal(t.step(said).kind, 'none', said)
  }
})

test('nothing is offered without a phrase it could be about, or about one that is too old, or already the command', () => {
  let t = fresh()
  assert.equal(t.step(FIX).kind, 'none', 'nothing heard before')
  t = fresh()
  t.noteHeard(HEARD)
  clock += HEARD_MS + 1
  assert.equal(t.step(FIX).kind, 'none', 'heard too long ago')
  t = fresh()
  t.noteHeard('да')
  assert.equal(t.step(FIX).kind, 'none', 'a word is not a phrase to teach')
  t = fresh()
  t.noteHeard('стоп стоп')
  assert.equal(t.step(FIX).kind, 'none', 'a stop is never taught')
  t = fresh()
  t.noteHeard('Открой проект Юг-Трансфер')
  assert.equal(t.step(FIX).kind, 'none', 'it was understood already: nothing to teach')
  t = fresh()
  t.noteHeard(HEARD)
  t.step(FIX)
  t.reset()
  assert.equal(t.pending(), null)
})

test('only an exact «да» to the open offer saves; a phrase is taught once', () => {
  for (const yes of ['да', 'Да.', 'да, запомни', 'Запомни', 'да запомни это', 'Джарвис, да', 'да, сохрани', 'Да, пожалуйста']) {
    const t = offered()
    const s = t.step(yes)
    assert.equal(s.kind, 'save', yes)
    assert.equal(t.pending(), null, 'the offer is spent')
    assert.equal(t.step('да').kind, 'none', 'a second «да» is nothing')
  }
})

test('«нет» does not save but the command asked for is carried out; «отмена» and «стоп» end everything', () => {
  const t = offered()
  const s = t.step('нет, не запоминай')
  assert.equal(s.kind, 'decline')
  if (s.kind === 'decline') assert.deepEqual(s.offer.command, YUG)
  for (const stop of ['отмена', 'Отмена!', 'стоп', 'хватит', 'отмени']) {
    const u = offered()
    assert.equal(u.step(stop).kind, 'cancel', stop)
    assert.equal(u.pending(), null)
  }
})

test('the first «да» or any unrelated phrase is not consent', () => {
  // «Да» before anything was offered: nothing here.
  const t = fresh()
  t.noteHeard(HEARD)
  assert.equal(t.step('да').kind, 'none')
  assert.equal(t.pending(), null)
  // A different phrase closes the offer: the «да» after it belongs to nothing.
  const u = offered()
  assert.equal(u.step('который час').kind, 'none')
  assert.equal(u.pending(), null)
  assert.equal(u.step('да').kind, 'none')
  // A phrase that is a new command closes it too, and is not swallowed.
  const v = offered()
  assert.equal(v.step('открой проект Юг-Трансфер').kind, 'none')
  assert.equal(v.step('да').kind, 'none')
})

test('a «да» after the offer has expired is not an answer', () => {
  const t = offered()
  clock += OFFER_MS - 1
  assert.notEqual(t.pending(), null)
  clock += 2
  assert.equal(t.pending(), null)
  assert.equal(t.step('да').kind, 'none')
})

test('a doubtful answer is asked about once more; a second one ends the offer', () => {
  for (const word of ['ага', 'ладно', 'давай', 'окей', 'ну да', 'да да', 'конечно']) {
    assert.equal(classifyAnswer(word), 'doubtful', word)
    const t = offered()
    const first = t.step(word)
    assert.deepEqual(first, { kind: 'again', say: SAY.again }, word)
    assert.notEqual(t.pending(), null, 'still open')
    assert.equal(t.step('ага').kind, 'cancel', 'a second doubtful one: nothing saved')
    assert.equal(t.pending(), null)
  }
  // The re-ask can still be answered properly, and gets a fresh deadline.
  const t = offered()
  clock += OFFER_MS - 1000
  t.step('ладно')
  clock += OFFER_MS - 1000
  assert.equal(t.step('да').kind, 'save')
})

test('classifying an answer', () => {
  assert.equal(classifyAnswer('да'), 'yes')
  assert.equal(classifyAnswer('нет'), 'no')
  assert.equal(classifyAnswer('не надо'), 'no')
  assert.equal(classifyAnswer('отмена'), 'cancel')
  assert.equal(classifyAnswer('да открой проект'), 'other')
  assert.equal(classifyAnswer('конечно нет'), 'other')
  assert.equal(classifyAnswer(''), 'other')
})

// ---------------------------------------------------------------- with the router

/** routePhrase as App.respond calls it: the dialog first, a taught phrase after the stop, the model last. */
function rig(opts: { taught?: Record<string, ReturnType<typeof parseCommand>>; broken?: boolean } = {}) {
  const t = fresh()
  const log: string[] = []
  const saved: { heard: string; corrected: string }[] = []
  const say = async (said: string) => {
    const route = await routePhrase(said, {
      calendarWaiting: () => false,
      calendar: async () => false,
      music: () => null,
      playMusic: async () => {},
      stale: () => false,
      project: isOpenProject,
      openProject: async () => void log.push('open (built-in)'),
      local: () => null,
      teach: async (p) => {
        const s = t.step(p)
        if (s.kind === 'none') return false
        if (s.kind === 'save') {
          saved.push({ heard: s.offer.heard, corrected: s.offer.corrected })
          log.push('saved')
        }
        if (s.kind === 'save' || s.kind === 'decline') log.push(`run ${s.offer.command.intent}`)
        else log.push(`say ${s.kind}`)
        return true
      },
      alias: async (p) => {
        if (opts.broken) return false
        const c = opts.taught?.[p.toLowerCase()]
        if (!c) return false
        log.push(`run taught ${c.intent}`)
        return true
      },
    })
    if (route === 'model') t.noteHeard(said)
    return route
  }
  return { say, log, saved, t }
}

test('through the router: a misheard phrase, the correction, the offer, the «да» — and the next time it is simply understood', async () => {
  const r = rig()
  assert.equal(await r.say(HEARD), 'model')
  assert.equal(await r.say(FIX), 'teach')
  assert.deepEqual(r.log, ['say offer'])
  assert.equal(await r.say('да'), 'teach')
  assert.deepEqual(r.log, ['say offer', 'saved', 'run open-project'])
  // The corrected phrase is kept as the catalogue read it: lower case, without punctuation.
  assert.deepEqual(r.saved, [{ heard: HEARD, corrected: 'открой проект юг трансфер' }])
  // Said again, and taught: found after the built-ins, run once, never to the model.
  const again = rig({ taught: { [HEARD]: YUG as never } })
  assert.equal(await again.say(HEARD), 'alias')
  assert.deepEqual(again.log, ['run taught open-project'])
})

test('through the router: a stop is the stop even if something was taught for it, and a built-in command is the built-in', async () => {
  const taught = { 'стоп': YUG as never, 'открой проект юг трансфер': YUG as never }
  const r = rig({ taught })
  assert.equal(await r.say('стоп'), 'stop')
  assert.equal(await r.say('Открой проект Юг-Трансфер'), 'project')
  assert.deepEqual(r.log, ['open (built-in)'])
})

test('through the router: an unreachable bridge is a plain miss, and the phrase goes to the model as it always did', async () => {
  const r = rig({ broken: true, taught: { [HEARD]: YUG as never } })
  assert.equal(await r.say(HEARD), 'model')
  assert.deepEqual(r.log, [])
})

test('the dialog is heard before music, project and the model, so the «да» is not taken by another command', async () => {
  const r = rig()
  await r.say(HEARD)
  await r.say(FIX)
  assert.equal(await r.say('отмена'), 'teach')
  assert.deepEqual(r.log, ['say offer', 'say cancel'])
  assert.equal(r.t.pending(), null)
  assert.equal(await r.say('да'), 'model', 'a «да» with nothing open is an ordinary phrase again')
})

test('wiring in App.tsx: the dialog is asked first, a taught phrase only runs catalogue commands, a stop closes the offer', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  assert.match(app, /teach: \(p\) => teachTurn\(p, t\),/)
  assert.match(app, /alias: usingBridge \? \(p\) => aliasTurn\(p, t\) : undefined,/)
  assert.match(app, /if \(route === 'model'\) teach\.current\?\.noteHeard\(said\)/)
  assert.match(app, /if \(STOP_ONLY\.test\(said\)\) \{\s+\/\/ A stop ends an open offer[\s\S]{0,160}teach\.current\?\.reset\(\)/)
  // A taught phrase is carried out through runCommand, which switches on the catalogue's intents only.
  const alias = app.slice(app.indexOf('const aliasTurn'), app.indexOf('const aliasTurn') + 600)
  assert.match(alias, /await runCommand\(hit\.command, t, said\)/)
  assert.doesNotMatch(alias, /eval\(|new Function|location\.|window\./)
  const run = app.slice(app.indexOf('const runCommand'), app.indexOf('const saveTaught'))
  assert.match(run, /switch \(c\.intent\) \{\s+case 'open-project':/)
  // The saving is the bridge's two steps, and a conflict is not settled by voice.
  const save = app.slice(app.indexOf('const saveTaught'), app.indexOf('const teachTurn'))
  assert.match(save, /if \(p\.duplicate\) return true/)
  assert.match(save, /if \(p\.conflict\) return false/)
  assert.match(save, /aliases\.current!\.confirm\(p\.id, p\.token\)/)
  // «Открываю…» is still waited for: the lead-in is the same breath.
  assert.match(app, /await localTurn\(lead \? `\$\{lead\} \$\{r\.say\}` : r\.say, t, said\)/)
})
