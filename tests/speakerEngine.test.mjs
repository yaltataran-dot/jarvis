/**
 * Production page: which engine the diagnostics name for a spoken line. The
 * bridge says in x-jarvis-tts what really produced the audio (yandex | piper),
 * so a line that fell back from Yandex to Piper is shown as Piper. The speaker
 * is the real one (tts.ts) against a fake browser; no request leaves the test.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'

// -- a fake clock ----------------------------------------------------------
let now = 0
let seq = 0
const due = new Map()
/** Microtasks, and a few real turns of the event loop: Response.blob() settles on those. */
const flush = async () => {
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 20; j++) await Promise.resolve()
    await new Promise((r) => setImmediate(r))
  }
}
async function advance(ms) {
  const end = now + ms
  for (;;) {
    const next = [...due].sort((a, b) => a[1].at - b[1].at)[0]
    if (!next || next[1].at > end) break
    now = next[1].at
    due.delete(next[0])
    next[1].fn()
    await flush()
  }
  now = end
  await flush()
}

// -- the bridge's /tts ------------------------------------------------------
/**
 * Every /tts request, in order. `respond(ms)` answers it with audio after
 * `ms`; left unanswered it hangs until its signal aborts it, as a stalled
 * download does.
 */
let calls = []
function ttsCall(init) {
  const text = JSON.parse(init.body).text
  return new Promise((resolve, reject) => {
    const call = {
      n: calls.length,
      text,
      signal: init.signal,
      aborted: false,
      respond(ms = 0, headers = {}) {
        globalThis.setTimeout(() => {
          if (!call.aborted) resolve(new Response(new Blob(['wav'], { type: `audio/wav;n=${call.n}` }), { headers }))
        }, ms)
      },
    }
    init.signal?.addEventListener('abort', () => {
      call.aborted = true
      reject(new DOMException('aborted', 'AbortError'))
    })
    calls.push(call)
  })
}

// -- the audio element ------------------------------------------------------
/** What played, by the text the blob was made from, and how each play ended. */
let played = []
let blobs = new Map()
const AUDIO_MS = 2000
/** diag.engine as it stood when each line started to play, by its text. */
let engineAtPlay = {}
class FakeAudio {
  constructor(url) {
    this.url = url
    this.text = blobs.get(url) ?? '?'
    this.paused = true
  }
  play() {
    this.paused = false
    engineAtPlay[this.text] = tts.diag.engine
    const entry = { text: this.text, how: 'playing' }
    played.push(entry)
    globalThis.setTimeout(() => {
      if (this.paused) return
      this.onplaying?.()
      globalThis.setTimeout(() => {
        if (this.paused) return
        this.paused = true
        entry.how = 'ended'
        this.onended?.()
      }, AUDIO_MS)
    }, 5)
    return Promise.resolve()
  }
  pause() {
    if (this.paused) return
    this.paused = true
    played.at(-1).how = 'paused'
    this.onpause?.()
  }
}

/** Sentences the system voice was asked to say (the fallback). */
let native = []

let tts
let capabilities
let server
const saved = {}

before(async () => {
  const g = globalThis
  for (const k of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'localStorage', 'document', 'speechSynthesis', 'SpeechSynthesisUtterance', 'requestAnimationFrame', 'cancelAnimationFrame', 'fetch', 'window', 'Audio']) {
    saved[k] = g[k]
  }
  server = await createServer({ configFile: false, root: new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), logLevel: 'silent', server: { middlewareMode: true, hmr: false }, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] } })

  g.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
  g.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
  g.window = g
  g.requestAnimationFrame = () => 0
  g.cancelAnimationFrame = () => {}
  g.Audio = FakeAudio
  const realCreate = URL.createObjectURL
  URL.createObjectURL = (blob) => {
    const url = realCreate(blob)
    const n = /n=(\d+)/.exec(blob.type)?.[1]
    blobs.set(url, n === undefined ? '?' : calls[Number(n)].text)
    return url
  }
  g.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/health')) {
      return new Response(JSON.stringify({ ok: true, tts: true, ttsEngine: 'piper', voices: ['ru_RU-irina-medium'], voice: 'ru_RU-irina-medium' }))
    }
    if (String(url).endsWith('/tts')) return ttsCall(init)
    throw new Error(`unexpected fetch ${url}`)
  }
  g.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text
    }
  }
  g.speechSynthesis = {
    getVoices: () => [],
    resume() {},
    pause() {},
    cancel() {},
    speak(u) {
      native.push(u.text)
      g.setTimeout(() => {
        u.onstart?.()
        g.setTimeout(() => u.onend?.(), 1000)
      }, 10)
    },
    addEventListener() {},
  }

  capabilities = await server.ssrLoadModule('/src/lib/capabilities.ts')
  await capabilities.probeCapabilities()
  assert.equal(capabilities.caps().ttsEngine, 'piper', 'the speaker is on the bridge voice')

  g.setTimeout = (fn, ms = 0) => {
    due.set(++seq, { at: now + ms, fn })
    return seq
  }
  g.clearTimeout = (t) => void due.delete(t)
  g.setInterval = () => 0
  g.clearInterval = () => {}

  tts = await server.ssrLoadModule('/src/lib/tts.ts')
})

after(async () => {
  const g = globalThis
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete g[k]
    else g[k] = v
  }
  await server.close()
})

async function reset() {
  await advance(300_000) // any earlier speaker's timers run out
  calls = []
  played = []
  native = []
  engineAtPlay = {}
}

// The bridge no longer swaps voices line by line: a Yandex failure is a status, never another voice
// (bridge/server.mjs /tts, ttsProvider.mjs). So audio in a voice other than the one the bridge named at
// boot can only come from an older bridge still running behind the page, and is not played (tts.ts).
test('diagnostics name the engine that really spoke each line; audio in a voice the bridge did not name is not played', async () => {
  await reset()
  const spk = tts.createSpeaker()
  spk.push('Это сказал чужой голос. А это Пайпер. ')
  await flush()
  assert.equal(calls.length, 2)
  calls[0].respond(50, { 'x-jarvis-tts': 'yandex' })
  calls[1].respond(50, { 'x-jarvis-tts': 'piper' })
  const ended = spk.end()
  await advance(AUDIO_MS * 4)
  await ended
  assert.equal(engineAtPlay['Это сказал чужой голос.'], undefined, 'the bridge named Piper at boot: Yandex audio is not played')
  assert.equal(engineAtPlay['А это Пайпер.'], 'piper')
  assert.equal(tts.diag.voice.includes('Yandex'), false, 'the voice that spoke was Piper')
})

test('an answer that names no engine keeps the engine the bridge reported at boot', async () => {
  await reset()
  const spk = tts.createSpeaker()
  spk.push('Без заголовка. ')
  await flush()
  calls[0].respond(50)
  const ended = spk.end()
  await advance(AUDIO_MS * 3)
  await ended
  assert.equal(engineAtPlay['Без заголовка.'], 'piper')
})
