import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CORE_LABEL, coreMode, coreWithModel, modelDownStatus } from '../src/lib/coreMode.ts'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('no model: waiting does not look like being ready, and everything else stays what it is', () => {
  const with_ = (phase: any, error: any = null, kind: any = 'fault', health: any = 'ok', down = true) => coreWithModel(coreMode(phase, error, kind, health), phase, down)
  for (const phase of ['dormant', 'waking', 'listening', 'thinking']) assert.equal(with_(phase), 'unavailable', phase)
  assert.equal(with_('tooling'), 'processing')
  assert.equal(with_('speaking'), 'speaking')
  assert.equal(with_('boot'), null)
  assert.equal(with_('listening', 'mic'), 'error', 'his own fault still outranks it')
  assert.equal(with_('listening', null, 'fault', 'down'), 'error')
  assert.equal(with_('listening', null, 'fault', 'recovering'), 'recovering')
  assert.equal(with_('listening', null, 'fault', 'ok', false), 'listening', 'with a model nothing changes')
  assert.equal(with_('thinking', null, 'fault', 'ok', false), 'processing')
  assert.ok(CORE_LABEL.ru.unavailable && CORE_LABEL.en.unavailable)
})

test('the status line says it only while he would otherwise look idle or busy, and a deaf recogniser speaks first', () => {
  assert.equal(modelDownStatus('listening', true, 'ok', true), 'МОДЕЛЬ НЕ ПОДКЛЮЧЕНА')
  assert.equal(modelDownStatus('dormant', true, 'ok', false), 'NO MODEL CONNECTED')
  assert.equal(modelDownStatus('thinking', true, 'ok', true), 'МОДЕЛЬ НЕ ПОДКЛЮЧЕНА')
  assert.equal(modelDownStatus('speaking', true, 'ok', true), null)
  assert.equal(modelDownStatus('listening', false, 'ok', true), null)
  assert.equal(modelDownStatus('listening', true, 'down', true), null)
  assert.equal(modelDownStatus('listening', true, 'recovering', true), null)
})

test('the refusal: a line in the dialog, never spoken, no alarm, and the turn ends through the usual finally', () => {
  const app = read('../src/App.tsx')
  const at = app.indexOf("err.kind === 'unavailable'")
  assert.ok(at > 0)
  const branch = app.slice(at, app.indexOf('return', at))
  assert.match(branch, /setModelDown\(err\.message\)/)
  assert.match(branch, /system: true/)
  assert.doesNotMatch(branch, /spk\.|say\(|speak/)
  assert.match(app.slice(at), /finally \{[\s\S]{0,120}stopEarly\(\)/)
  assert.match(app, /setModelDown\(null\)[\s\S]{0,80}role: 'jarvis', text: ''/, 'the first word of an answer clears it')
  assert.match(app, /finally \{\s+stopEarly\(\)[\s\S]{0,120}probeModel\(\)/, 'each turn ends by asking what holds now')
  const hud = read('../src/ui/Hud.tsx')
  assert.match(hud, /turn\.system \? t\.system/)
  assert.match(read('../src/lib/bridge.ts'), /msg\.kind === 'unavailable'/)
})
