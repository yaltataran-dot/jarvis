import { assertHttpGuards, loadHttp, request, serverSource } from './serverSource.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chooseEngine } from '../bridge/ttsProvider.mjs'

/**
 * The active /health handler with controlled provider, recognizer, and model status.
 */

const MODEL = { ready: false }
const KEY = 'eleven-secret-key-0123456789'
let setup
const calls = []
const deps = {
  LANG: 'ru',
  get TTS() { return { provider: setup.provider ?? 'piper' } },
  ttsEngineNow: () => chooseEngine({ provider: setup.provider ?? 'piper' }, setup.voices.length > 0, setup.yandex),
  yandexDetail: () => ({ spent: 0 }),
  MODEL_LINK: { status: () => MODEL },
  AUTOLEARN: null,
  MEMORY_METRICS: null,
  elevenKey: () => (calls.push('elevenKey'), setup.eleven ? KEY : null),
  sttEngine: () => (calls.push('sttEngine'), setup.stt),
  piperVoices: (lang) => (calls.push(`piperVoices:${lang}`), setup.voices),
  defaultPiperVoice: (lang) => (calls.push(`defaultPiperVoice:${lang}`), setup.voices[1] ?? setup.voices[0] ?? null),
}
async function health(s) {
  setup = s
  calls.length = 0
  const res = await request(loadHttp(deps), { url: '/health' })
  const r = { status: res.status, headers: new Headers(res.headers) }
  const text = res.body.toString()
  return { r, text, body: JSON.parse(text), calls: [...calls] }
}

const FIELDS = ['ok', 'tts', 'stt', 'sttRealtime', 'sttEngine', 'ttsEngine', 'model', 'voices', 'voice']

test('nothing configured: text and browser recognition', async () => {
  const { r, body, calls } = await health({ eleven: false, stt: null, voices: [] })
  assert.equal(r.status, 200)
  assert.deepEqual(body, { ok: true, tts: false, stt: false, sttRealtime: false, sttEngine: null, ttsEngine: null, model: MODEL, voices: [], voice: null })
  assert.deepEqual(Object.keys(body), FIELDS, 'the fields, in their order')
  assert.deepEqual(calls, ['elevenKey', 'sttEngine'], 'no default voice asked for without Piper')
})

test('Deepgram key and Piper voices (the production set-up): Deepgram listens, Piper speaks with its default voice', async () => {
  const { body, calls } = await health({ eleven: false, stt: 'deepgram', voices: ['ru_RU-denis-medium', 'ru_RU-irina-medium'] })
  assert.deepEqual(body, {
    ok: true, tts: true, stt: false, sttRealtime: true, sttEngine: 'deepgram', ttsEngine: 'piper', model: MODEL,
    voices: ['ru_RU-denis-medium', 'ru_RU-irina-medium'], voice: 'ru_RU-irina-medium',
  })
  assert.deepEqual(calls, ['elevenKey', 'piperVoices:ru', 'sttEngine', 'defaultPiperVoice:ru'])
})

test('an ElevenLabs key enables recognition only; the key never appears in health', async () => {
  const { body, text, calls } = await health({ eleven: true, stt: 'elevenlabs', voices: ['ru_RU-irina-medium'] })
  assert.deepEqual(body, { ok: true, tts: true, stt: true, sttRealtime: true, sttEngine: 'elevenlabs', ttsEngine: 'piper', model: MODEL, voices: ['ru_RU-irina-medium'], voice: 'ru_RU-irina-medium' })
  assert.deepEqual(calls, ['elevenKey', 'piperVoices:ru', 'sttEngine', 'defaultPiperVoice:ru'])
  assert.ok(!text.includes(KEY))
  const unavailable = await health({ eleven: true, stt: 'elevenlabs', voices: [] })
  assert.deepEqual(unavailable.body, {
    ok: true, tts: false, stt: true, sttRealtime: true, sttEngine: 'elevenlabs',
    ttsEngine: null, model: MODEL, voices: [], voice: null,
  })
  assert.ok(!unavailable.text.includes(KEY))
})

test('Deepgram can listen while configured Yandex speaks', async () => {
  const { body } = await health({ eleven: true, stt: 'deepgram', voices: [], provider: 'yandex', yandex: true })
  assert.deepEqual(body, { ok: true, tts: true, stt: true, sttRealtime: true, sttEngine: 'deepgram', ttsEngine: 'yandex', model: MODEL, yandex: { spent: 0 }, voices: [], voice: null })
})

test('the answer is 200 JSON with the CORS headers and no cache header, as before', async () => {
  const { r } = await health({ eleven: false, stt: null, voices: [] })
  assert.equal(r.headers.get('content-type'), 'application/json')
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://page.example')
  assert.equal(r.headers.get('vary'), 'origin')
  assert.equal(r.headers.get('cache-control'), null)
})

test('every field the page reads at boot is in the answer, in every set-up, with the type the page expects', async () => {
  const fields = ['model', 'stt', 'sttEngine', 'sttRealtime', 'tts', 'ttsEngine', 'voice', 'voices']
  for (const s of [
    { eleven: false, stt: null, voices: [] },
    { eleven: false, stt: 'deepgram', voices: ['ru_RU-irina-medium'] },
    { eleven: true, stt: 'elevenlabs', voices: [] },
  ]) {
    const { body } = await health(s)
    for (const f of fields) assert.ok(f in body, `${f} present`)
    assert.equal(typeof body.model, 'object', 'the page reads model.available and model.message')
    assert.equal(typeof body.tts, 'boolean')
    assert.equal(typeof body.stt, 'boolean')
    assert.equal(typeof body.sttRealtime, 'boolean')
    assert.ok(body.sttEngine === null || body.sttEngine === 'deepgram' || body.sttEngine === 'elevenlabs')
    assert.ok(body.ttsEngine === null || body.ttsEngine === 'piper' || body.ttsEngine === 'yandex')
    assert.ok(Array.isArray(body.voices) && body.voices.every((v) => typeof v === 'string'))
    assert.ok(body.voice === null || typeof body.voice === 'string')
  }
  const caps = readFileSync(new URL('../src/lib/capabilities.ts', import.meta.url), 'utf8')
  const read = [...new Set([...caps.matchAll(/\bh\.([a-zA-Z]+)/g)].map((m) => m[1]))]
  assert.deepEqual(read.sort(), fields.sort(), 'what capabilities.ts reads')
})

test('wiring: health stays public, behind Host and Origin checks', async () => {
  assertHttpGuards("if (req.method === 'GET' && req.url === '/health')", { publicRoute: true })
  assert.match(serverSource, /const ttsEngineNow = \(\) => chooseEngine\(TTS, piperVoices\(LANG\)\.length > 0, yandexReady\(YANDEX\)\)/)
  assert.equal((await request(loadHttp(deps, { trusted: false, closed: true }), { url: '/health' })).status, 200)
  for (const headers of [{ host: 'evil.example' }, { origin: 'https://evil.example' }]) {
    const res = await request(loadHttp(deps), { url: '/health', headers })
    assert.equal(res.status, 403)
    assert.equal(res.headers['access-control-allow-origin'], undefined)
  }
})
