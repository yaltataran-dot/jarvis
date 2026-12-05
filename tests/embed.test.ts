import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { drawnMessage, embedRequest, embedState, panelCommand, stateMessage, type EmbedInput } from '../src/ui/embed.ts'

const base: EmbedInput = {
  phase: 'dormant',
  error: null,
  errorKind: 'fault',
  voiceHealth: 'ok',
  link: 'ok',
  linkNote: null,
  micElsewhere: false,
  ru: true,
}
const at = (o: Partial<EmbedInput>) => embedState({ ...base, ...o })

test('the emblem only when framed and asked for; the hand-over only with it', () => {
  assert.deepEqual(embedRequest('?embed=core', true), { embedded: true, handoff: false })
  assert.deepEqual(embedRequest('?embed=core&handoff=1', true), { embedded: true, handoff: true })
  assert.deepEqual(embedRequest('?embed=core', false), { embedded: false, handoff: false }, 'opened on its own: his own page')
  assert.deepEqual(embedRequest('?handoff=1', true), { embedded: false, handoff: false })
  assert.deepEqual(embedRequest('', true), { embedded: false, handoff: false })
})

test("the panel's commands are read only from its own messages, at this version", () => {
  assert.equal(panelCommand({ source: 'yug-panel', v: 1, type: 'gesture' }), 'gesture')
  assert.equal(panelCommand({ source: 'yug-panel', v: 1, type: 'activate' }), 'activate')
  for (const junk of [null, 'gesture', 1, {}, { source: 'yug-panel', v: 2, type: 'gesture' }, { source: 'other', v: 1, type: 'gesture' }, { source: 'yug-panel', v: 1, type: 'eval' }]) {
    assert.equal(panelCommand(junk), null, JSON.stringify(junk))
  }
})

test('the real states, as the HUD has them, with their words', () => {
  assert.deepEqual(at({ phase: 'dormant' }), { mode: 'idle', label: 'Ожидание', detail: null })
  assert.equal(at({ phase: 'waking' }).mode, 'waking')
  assert.equal(at({ phase: 'listening' }).label, 'Слушаю')
  assert.equal(at({ phase: 'thinking' }).mode, 'processing')
  assert.equal(at({ phase: 'tooling' }).mode, 'processing')
  assert.deepEqual(at({ phase: 'speaking' }), { mode: 'speaking', label: 'Ответ', detail: null })
  assert.equal(at({ phase: 'dormant', voiceHealth: 'recovering' }).mode, 'recovering')
  assert.equal(at({ phase: 'boot' }).mode, 'starting')
  assert.equal(at({ phase: 'offline' }).mode, 'starting')
})

test('trouble is said plainly: the microphone, a failed start, the bridge, another tab', () => {
  const mic = at({ error: 'Доступ к микрофону запрещён.' })
  assert.deepEqual(mic, { mode: 'error', label: 'Ошибка', detail: 'Доступ к микрофону запрещён.' })
  assert.deepEqual(at({ phase: 'offline', error: 'Power-up failed: x' }), { mode: 'error', label: 'Ошибка', detail: 'Power-up failed: x' })
  assert.equal(at({ voiceHealth: 'down' }).mode, 'error', 'waiting for his name with nothing listening is an error')

  const down = at({ link: 'down' })
  assert.equal(down.mode, 'error')
  assert.equal(down.label, 'Нет связи')
  assert.match(down.detail!, /Нет связи с мостом/)
  assert.match(at({ link: 'down', error: 'Лимит.' }).detail!, /^Лимит\. Нет связи/)

  const elsewhere = at({ micElsewhere: true, link: 'down' })
  assert.equal(elsewhere.mode, 'elsewhere', 'another tab first: this one is not at fault')
  assert.match(elsewhere.detail!, /другой вкладке/)
  assert.equal(at({ phase: 'boot', micElsewhere: true }).mode, 'starting')
})

test('outside trouble keeps the state and says why; a reconnect is a quiet detail', () => {
  assert.deepEqual(at({ phase: 'listening', error: 'Лимит исчерпан.', errorKind: 'service' }), { mode: 'listening', label: 'Слушаю', detail: 'Лимит исчерпан.' })
  assert.deepEqual(at({ link: 'reconnecting' }), { mode: 'idle', label: 'Ожидание', detail: 'Переподключение…' })
  assert.equal(at({ linkNote: 'Связь восстановлена.' }).detail, 'Связь восстановлена.')
})

test('the message the panel reads', () => {
  assert.deepEqual(stateMessage({ mode: 'idle', label: 'Ожидание', detail: null }), {
    source: 'jarvis-core',
    v: 1,
    type: 'state',
    mode: 'idle',
    label: 'Ожидание',
    detail: null,
  })
})

test('the panel is told when his reactor is on screen, and when it has stopped', () => {
  assert.deepEqual(drawnMessage(true), { source: 'jarvis-core', v: 1, type: 'drawn', drawn: true })
  assert.deepEqual(drawnMessage(false), { source: 'jarvis-core', v: 1, type: 'drawn', drawn: false })
})

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r/g, '')

test('the emblem is his own reactor, drawn small — not a second picture of it', () => {
  const core = src('src/ui/EmbedCore.tsx')
  assert.match(core, /<Scene compact onDrawn=\{\(\) => tell\(true\)\} \/>/)
  assert.match(core, /window\.parent\.postMessage\(drawnMessage\(drawn\), location\.origin\)/)
  assert.doesNotMatch(core, /getContext\('2d'\)/, 'no hand-drawn wave of its own')
  const scene = src('src/scene/Scene.tsx')
  assert.match(scene, /fit: compact \? FIT_COMPACT : FIT_FULL/)
})

test('wiring: the panel is heard only from the parent on this origin; the state goes only to this origin', () => {
  const app = src('src/App.tsx')
  assert.match(app, /if \(e\.source !== window\.parent \|\| e\.origin !== location\.origin\) return/)
  assert.match(app, /if \(EMBEDDED\) return <EmbedCore \/>/)
  const core = src('src/ui/EmbedCore.tsx')
  assert.match(core, /window\.parent\.postMessage\(stateMessage\(state\), location\.origin\)/)
})

test('wiring: no start-up music in the emblem, and «открой проект» from it goes nowhere', () => {
  const app = src('src/App.tsx')
  assert.match(app, /if \(!EMBEDDED\) \{\n {6}sfx\.play\('boot'\)/)
  const turn = app.slice(app.indexOf('const projectTurn'), app.indexOf('// -- calendar'))
  // From the emblem nothing is opened: «уже открыт» is said (with a lead-in only when a taught phrase brought it here), and that is all.
  assert.match(turn, /if \(EMBEDDED\) \{[\s\S]{0,120}localTurn\(lead \? `\$\{lead\} \$\{PROJECT_SAY\.here\}` : PROJECT_SAY\.here, t, said\)\r?\n {6}return/)
})

test('wiring: the microphone opens only in the tab that has it', () => {
  const app = src('src/App.tsx')
  const quiet = /const quietRestart = async \(\) => \{([\s\S]*?)\n {4}\}\n/.exec(app)?.[1] ?? ''
  assert.match(quiet, /if \(!owner\.owns\(\)\) return/)
  assert.match(app, /if \(!owner\.owns\(\)\) return\n {6}if \(plan === 'tap'\) armTap\(\)/, 'the return restart too')
  assert.match(app, /if \(!owner\.owns\(\)\) step\('mic', 'warn'/, 'the start-up checklist does not open it either')
  assert.match(app, /if \(phase !== 'offline' \|\| EMBEDDED\) return[\s\S]{0,80}owner\.elsewhere\(\)\.then\(\(taken\) => \{\n {6}if \(gone \|\| taken\) return/, 'nor the clap')
})

test('no stylesheet holds his start: the fonts are added from main.tsx, and not at all in the emblem', () => {
  // A slow Google Fonts used to hold every script behind index.css's @import:
  // the emblem waited 25 s and said he had not loaded.
  assert.doesNotMatch(src('src/index.css'), /@import/)
  assert.doesNotMatch(src('index.html'), /<link[^>]+fonts\.googleapis\.com[^>]+stylesheet|rel="stylesheet"[^>]+fonts\.googleapis/)
  const main = src('src/main.tsx')
  assert.match(main, /if \(!embedded\) \{\n {2}const fonts = document\.createElement\('link'\)/)
})

test("the emblem's reactor waits lit, as when dormant, until he is powered on: it does not go dark under «Запуск»", () => {
  const scene = src('src/scene/Scene.tsx')
  assert.match(scene, /const phase: Phase = compact && now === 'offline' \? 'dormant' : now/)
})

test("the emblem has the working screen's centre state over its reactor: the same component, no second copy", () => {
  const embed = src('src/ui/EmbedCore.tsx')
  assert.match(embed, /import \{ CoreState \} from '\.\/CoreState'/)
  assert.match(embed, /<CoreState mode=\{mode\} level=\{level\} compact \/>/)
  assert.match(src('src/ui/Hud.tsx'), /import \{ CoreState \} from '\.\/CoreState'/)
  assert.doesNotMatch(src('src/ui/Hud.tsx'), /function CoreState/)
  // Drawn after the scene, inside the guard that hides both if the scene fails.
  assert.match(embed, /<Scene compact onDrawn=\{\(\) => tell\(true\)\} \/>\s+<State \/>/)
})
