import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { assertHttpGuards, loadHttp, loadSource, request, serverSource } from './serverSource.mjs'
import { abortOnClose, chooseEngine, speechFailureStatus } from '../bridge/ttsProvider.mjs'
import { installLogRedaction, redactSecrets, registerSecrets } from '../bridge/secrets.mjs'

const MAX_BODY = 64 * 1024
const KEY = 'xi-secret-key-0123456789abcdef'
const WAV = Buffer.from('RIFF....WAVEfmt fake-wav-bytes')
const YANDEX = { key: KEY }
const yandex = readFileSync(new URL('../bridge/yandexTts.mjs', import.meta.url), 'utf8')
const reasonOf = loadSource(yandex.slice(yandex.indexOf('export const reasonOf'), yandex.indexOf('/** Started blocks')).replace('export ', ''), 'reasonOf')
registerSecrets([KEY])

let s
beforeEach(() => {
  s = {
    provider: 'piper', voices: ['ru_RU-irina-medium'], ready: true,
    piper: async () => WAV, yandex: async () => ({ wav: WAV, source: 'paid' }),
    piperCalls: [], yandexCalls: [], logs: [], failures: 0, aborts: 0, cap: 0,
  }
})

function post(body, options = {}) {
  const logger = Object.fromEntries(['log', 'info', 'debug', 'error', 'warn'].map((method) => [method, (line) => s.logs.push(line)]))
  installLogRedaction(logger)
  const handler = loadHttp({
    LANG: 'ru', TTS: { provider: s.provider }, YANDEX, chooseEngine, abortOnClose, redactSecrets,
    piperVoices: (lang) => lang === 'ru' ? s.voices : [],
    piperSpeak: async (...args) => { s.piperCalls.push(args); s.signal = args[4]; return s.piper() },
    yandexReady: (cfg) => { assert.equal(cfg, YANDEX); return s.ready },
    YANDEX_BUDGET: {
      noteAbort: () => s.aborts++,
      noteFailure: () => s.failures++,
      noticeCapOnce: () => ++s.cap === 1,
      snapshot: () => ({}),
    },
    YANDEX_CACHE: {},
    speakLine: async (args) => { s.yandexCalls.push(args); return s.yandex() },
    reasonOf, speechFailureStatus, describeYandex: () => 'counts only', console: logger,
  }, options)
  return request(handler, { method: 'POST', url: '/tts', body, headers: options.headers, onResponse: options.onResponse })
}

test('no configured speech engine: 503, said in words, nothing else tried', async () => {
  s.voices = []
  const r = await post(JSON.stringify({ text: 'Готово, сэр.' }))
  assert.equal(r.status, 503)
  assert.equal(r.body.toString(), 'no speech engine')
  assert.equal(r.headers['access-control-allow-origin'], 'https://page.example')
  assert.equal(s.piperCalls.length + s.yandexCalls.length, 0)
})

test('a body that is not JSON, or has no text: 400 with the reason, nothing spoken', async () => {
  for (const [body, why] of [['{not json', 'bad json'], [JSON.stringify({}), 'no text'], [JSON.stringify({ text: '' }), 'no text'], [JSON.stringify({ text: 42 }), 'no text'], ['', 'no text']]) {
    const r = await post(body)
    assert.equal(r.status, 400, body)
    assert.equal(r.body.toString(), why, body)
  }
  assert.equal(s.piperCalls.length, 0)
})

test(`a body over ${MAX_BODY} characters: 400 "body too large"; nothing spoken`, async () => {
  assert.equal(MAX_BODY, 65536)
  const r = await post(JSON.stringify({ text: 'x'.repeat(MAX_BODY + 100) }))
  assert.equal(r.status, 400)
  assert.equal(r.body.toString(), 'body too large')
  assert.equal(r.requestDestroyed, true)
  assert.equal(s.piperCalls.length, 0)
})

test('Piper only: a whole WAV, with its length and no-cache; the voice and style passed as asked', async () => {
  const r = await post(JSON.stringify({ text: 'Готово, сэр.', voice: 'ru_RU-denis-medium', style: 'announce' }))
  assert.equal(r.status, 200)
  assert.equal(r.headers['content-type'], 'audio/wav')
  assert.equal(r.headers['content-length'], WAV.length)
  assert.equal(r.headers['cache-control'], 'no-cache')
  assert.equal(r.headers['access-control-allow-origin'], 'https://page.example')
  assert.deepEqual(r.body, WAV)
  assert.deepEqual(s.piperCalls, [['Готово, сэр.', 'ru', 'ru_RU-denis-medium', 'announce', s.signal]])
  assert.equal(s.yandexCalls.length, 0, 'Piper never calls Yandex')
})

test('Piper: a voice or style that is not a string becomes the default (no voice, "normal")', async () => {
  await post(JSON.stringify({ text: 'Да.', voice: 7, style: { x: 1 } }))
  assert.deepEqual(s.piperCalls, [['Да.', 'ru', null, 'normal', s.signal]])
})

test('Piper failing: 502 with its message, redacted; logged', async () => {
  s.piper = async () => {
    throw new Error(`piper exited 1 (key ${KEY})`)
  }
  const r = await post(JSON.stringify({ text: 'Да.' }))
  assert.equal(r.status, 502)
  assert.equal(r.body.toString(), 'piper exited 1 (key [скрыто])')
  assert.ok(s.logs.some((l) => l.startsWith('[jarvis] piper failed: piper exited 1')))
  assert.ok(s.logs.every((line) => !line.includes(KEY)))
})

test('Yandex sends the selected line once and replies with the whole WAV and its source', async () => {
  s.provider = 'yandex'
  const r = await post('{"text":"Готово."}')
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, WAV)
  assert.deepEqual(r.headers, {
    vary: 'origin', 'access-control-allow-origin': 'https://page.example',
    'access-control-allow-headers': 'content-type', 'access-control-expose-headers': 'x-jarvis-tts',
    'content-type': 'audio/wav', 'content-length': WAV.length, 'cache-control': 'no-cache',
    'x-jarvis-tts': 'yandex', 'x-jarvis-tts-source': 'paid',
  })
  assert.equal(s.yandexCalls.length, 1)
  assert.equal(s.yandexCalls[0].cfg, YANDEX)
  assert.equal(s.yandexCalls[0].text, 'Готово.')
  assert.ok(s.yandexCalls[0].signal instanceof AbortSignal)
  assert.equal(s.yandexCalls[0].signal.aborted, false)
  assert.deepEqual(s.piperCalls, [])
})

test('Yandex budget and length refusals return their own status without a Piper fallback', async () => {
  s.provider = 'yandex'
  for (const [kind, status, reason] of [['budget', 429, 'daily cap reached'], ['too-long', 413, 'line over the length limit'], ['budget', 429, 'daily cap reached']]) {
    s.yandex = async () => { throw Object.assign(new Error(KEY), { kind }) }
    const r = await post('{"text":"private sentence"}')
    assert.equal(r.status, status)
    assert.equal(r.body.toString(), reason)
  }
  assert.equal(s.logs.filter((line) => line.includes('DAILY CAP REACHED')).length, 1)
  assert.ok(s.logs.every((line) => !line.includes(KEY) && !line.includes('private sentence')))
  assert.equal(s.failures, 0)
  assert.deepEqual(s.piperCalls, [])
})

test('Yandex authorization refusal returns a fixed 403 with no upstream body', async () => {
  s.provider = 'yandex'
  s.voices = []
  s.yandex = async () => { throw Object.assign(new Error(KEY), { kind: 'auth', status: 401 }) }
  const r = await post('{"text":"Да."}')
  assert.equal(r.status, 403)
  assert.equal(r.body.toString(), 'authorization refused')
  assert.equal(s.failures, 1)
  assert.ok(s.logs.every((line) => !line.includes(KEY)))
  assert.deepEqual(s.piperCalls, [])
})

test('Yandex readiness and connection failure never switch to Piper', async () => {
  s.provider = 'yandex'
  s.ready = false
  assert.equal((await post('{"text":"Да."}')).status, 503)
  assert.deepEqual(s.yandexCalls, [])
  s.ready = true
  s.yandex = async () => { throw Object.assign(new Error(KEY), { kind: 'network' }) }
  const r = await post('{"text":"Да."}')
  assert.equal(r.status, 503)
  assert.equal(r.body.toString(), 'network error')
  assert.equal(s.failures, 1)
  assert.deepEqual(s.piperCalls, [])
})

test('Yandex early close sends no partial audio, and cancellation destroys the response without fallback', async () => {
  s.provider = 'yandex'
  s.yandex = async () => { throw Object.assign(new Error(KEY), { kind: 'closed' }) }
  const r = await post('{"text":"Да."}')
  assert.equal(r.status, 503)
  assert.equal(r.body.toString(), 'connection closed early')
  let response
  s.yandex = async () => {
    response.emit('close')
    assert.equal(s.yandexCalls.at(-1).signal.aborted, true)
    throw new DOMException('cancelled', 'AbortError')
  }
  const aborted = await post('{"text":"Да."}', { onResponse: (res) => { response = res } })
  assert.equal(aborted.destroyed, true)
  assert.equal(aborted.status, undefined)
  assert.equal(aborted.body, undefined)
  assert.equal(s.aborts, 1)
  assert.deepEqual(s.piperCalls, [])
})

test('wiring: /tts selects the configured provider after access checks and redacts errors', async () => {
  assertHttpGuards("if (req.method === 'POST' && req.url === '/tts')")
  assert.match(serverSource, /const TTS = ttsConfig\(\)/)
  assert.match(serverSource, /installLogRedaction\(console\)/)
  for (const options of [{ trusted: false }, { headers: { host: 'evil.example' } }, { headers: { origin: 'https://evil.example' } }]) {
    assert.equal((await post('{"text":"Да."}', options)).status, 403)
  }
  assert.deepEqual(s.piperCalls, [])
  assert.deepEqual(s.yandexCalls, [])
})
