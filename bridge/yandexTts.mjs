/**
 * Yandex LiveTTS for /tts: the contract, a spending cap, and one synthesis.
 *
 * Contract (aistudio.yandex.ru/ru/docs/speechkit/tts/api/tts-realtime):
 *   wss://ai.api.cloud.yandex.net/v1/realtime/openai
 *       ?model=gpt://<folder_id>/speech-realtime-tts-live/latest
 *   Authorization: Api-Key <key>   (service account with ai.models.user,
 *                                   key scope yc.ai.foundationModels.execute)
 *   -> session.update  { session: { type:'realtime', output_modalities:['audio'],
 *        audio:{ output:{ format:{type:'audio/pcm', rate}, voice, role } } } }
 *   -> conversation.item.create  (user message, input_text)
 *   -> response.create
 *   <- response.output_audio.delta  (base64 PCM16)  ... response.done | error
 * The voice is a LiveTTS voice and the role is its "амплуа"; neither is an AI
 * Studio agent's id. Speed is not set: LiveTTS does not support it.
 *
 * Documented nowhere, and so handled here rather than assumed:
 *   - cancelling a synthesis: the socket is closed;
 *   - the longest text of one response.create and the concurrent sessions:
 *     lines over maxChars are not sent, and a socket is opened per line and
 *     closed at its end, so none is held;
 *   - the sample layout: PCM16 mono is assumed (WAV header below).
 *
 * Money. The price is per started block of 250 characters of the text given to
 * response.create, so a line's cost is known before it is sent. A daily cap is
 * required: with none set, or its record unreadable, nothing is sent. Failed and
 * cancelled lines are still counted once response.create has gone out.
 *
 * Repeated short lines. A line the bridge has already paid for and kept (a
 * bounded in-memory cache of the audio, keyed by a hash of text, voice, role,
 * rate and model) is served again without a socket, a reservation or a cent,
 * also when the day's cap is spent. Only audio that arrived whole is kept; an
 * error, an empty answer or a stopped line never is. Two identical lines at the
 * same moment share one request. Nothing is written to disk, and the text is
 * never stored — only its hash.
 *
 * Nothing here logs, retries or touches a response. The key leaves this module
 * only in the Authorization header, and no thrown message carries the text, the
 * key or anything the server said.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import WebSocket from 'ws'

export const UNIT_CHARS = 250
export const DEFAULT_PRICE_RUB = 0.25
export const DEFAULT_RATE = 44100
export const DEFAULT_TIMEOUT_MS = 10_000
export const DEFAULT_MAX_CHARS = 250
export const DEFAULT_CACHE_MAX_CHARS = 120
export const DEFAULT_CACHE_MB = 24
export const DEFAULT_CACHE_ENTRIES = 64
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000

const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const positive = (v) => {
  const n = Number(clean(v))
  return clean(v) !== undefined && Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * Settings from the environment (all JARVIS_YANDEX_*, bridge-only). The key is
 * read through `key()` so the object can be logged or serialised safely.
 * No voice or role has a default: they are chosen, not guessed.
 */
export function yandexConfig(env = process.env) {
  const rate = Number(clean(env.JARVIS_YANDEX_SAMPLE_RATE))
  const word = (v) => (/^[a-z][a-z_]{1,24}$/.test(clean(v) ?? '') ? clean(v) : undefined)
  return {
    key: () => clean(env.JARVIS_YANDEX_API_KEY) ?? null,
    folderId: /^[A-Za-z0-9]{8,40}$/.test(clean(env.JARVIS_YANDEX_FOLDER_ID) ?? '') ? clean(env.JARVIS_YANDEX_FOLDER_ID) : undefined,
    voice: word(env.JARVIS_YANDEX_VOICE),
    role: word(env.JARVIS_YANDEX_ROLE),
    rate: Number.isInteger(rate) && rate >= 8000 && rate <= 48000 ? rate : DEFAULT_RATE,
    timeoutMs: Math.min(60_000, positive(env.JARVIS_YANDEX_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS),
    maxChars: Math.floor(positive(env.JARVIS_YANDEX_MAX_CHARS) ?? DEFAULT_MAX_CHARS),
    priceRub: positive(env.JARVIS_YANDEX_PRICE_RUB) ?? DEFAULT_PRICE_RUB,
    dailyLimitRub: positive(env.JARVIS_YANDEX_DAILY_LIMIT_RUB),
    spendFile: clean(env.JARVIS_YANDEX_SPEND_FILE),
    // For tests only: a stand-in service on THIS machine. Anything that is not a
    // plain loopback ws:// address is ignored, so the key can never be sent to
    // another host by a stray setting.
    wsUrl: /^ws:\/\/(127\.0\.0\.1|localhost)(:\d{2,5})?(\/|$)/.test(clean(env.JARVIS_YANDEX_WS_URL) ?? '') ? clean(env.JARVIS_YANDEX_WS_URL) : undefined,
    // Short lines only (greeting, acknowledgements, fillers repeat; answers do
    // not). 0 megabytes switches the cache off.
    cacheMaxChars: Math.min(
      Math.floor(positive(env.JARVIS_YANDEX_CACHE_MAX_CHARS) ?? DEFAULT_CACHE_MAX_CHARS),
      Math.floor(positive(env.JARVIS_YANDEX_MAX_CHARS) ?? DEFAULT_MAX_CHARS),
    ),
    cacheBytes: Math.max(0, Math.floor(megabytes(env.JARVIS_YANDEX_CACHE_MB) * 1024 * 1024)),
    cacheEntries: Math.max(1, Math.floor(positive(env.JARVIS_YANDEX_CACHE_ENTRIES) ?? DEFAULT_CACHE_ENTRIES)),
  }
}

/** Megabytes from the environment: a number >= 0 (0 = off), else the default. */
function megabytes(v) {
  const n = Number(clean(v))
  return clean(v) !== undefined && Number.isFinite(n) && n >= 0 ? n : DEFAULT_CACHE_MB
}

/**
 * Everything needed to speak is set (the cap is checked per line, by the budget). The role is optional: without
 * JARVIS_YANDEX_ROLE none is sent and the voice speaks in its default delivery (01.12.2026: Denis, no role).
 */
export const yandexReady = (cfg) => Boolean(cfg.key() && cfg.folderId && cfg.voice)

/** What is missing, by name, for the start-up line. */
export const yandexMissing = (cfg) =>
  [
    ['JARVIS_YANDEX_API_KEY', cfg.key()],
    ['JARVIS_YANDEX_FOLDER_ID', cfg.folderId],
    ['JARVIS_YANDEX_VOICE', cfg.voice],
    ['JARVIS_YANDEX_DAILY_LIMIT_RUB', cfg.dailyLimitRub],
  ]
    .filter(([, v]) => !v)
    .map(([n]) => n)

/** Failure kinds only; never text, key or the server's words. */
export class YandexError extends Error {
  constructor(kind, status) {
    super(status ? `yandex ${kind} (${status})` : `yandex ${kind}`)
    this.name = 'YandexError'
    this.kind = kind
    this.status = status ?? 0
  }
}

/** A failure kind in words, for the log and the diagnostics. No text, no key, nothing the server said. */
export const reasonOf = (kind) =>
  ({
    budget: 'daily cap reached',
    'too-long': 'line over the length limit',
    auth: 'authorization refused',
    refused: 'connection refused by the service',
    timeout: 'timed out',
    closed: 'connection closed early',
    network: 'network error',
    api: 'service reported an error',
    empty: 'no audio came back',
    'no-config': 'not configured',
  })[kind] ?? 'error'

/** Started blocks of 250 characters, at least one. */
export const unitsFor = (text) => Math.max(1, Math.ceil(text.length / UNIT_CHARS))

const dayOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

/**
 * The daily cap and the counters. In memory, and in `spendFile` too when one is
 * set so a restart does not reopen the day; a file that exists but cannot be
 * read blocks everything (the state is unknown). Without a file the day starts
 * again at zero on every restart: a limit of this process, said so.
 */
export function createSpendCap(cfg, { now = () => new Date(), read = readFileSync, write = writeFileSync, rename = renameSync, exists = existsSync } = {}) {
  const fresh = (day) => ({ day, requests: 0, chars: 0, units: 0, rub: 0 })
  let state = fresh(dayOf(now()))
  let unknown = false
  let pendingRub = 0
  const counters = { blocked: 0, failed: 0, aborted: 0, fellBack: 0, cacheHits: 0 }
  let noticedDay = ''

  if (cfg.spendFile && exists(cfg.spendFile)) {
    try {
      const s = JSON.parse(read(cfg.spendFile, 'utf8'))
      const ok = ['requests', 'chars', 'units', 'rub'].every((k) => Number.isFinite(s?.[k]) && s[k] >= 0) && typeof s.day === 'string'
      if (!ok) throw new Error('shape')
      state = { day: s.day, requests: s.requests, chars: s.chars, units: s.units, rub: s.rub }
    } catch {
      unknown = true
    }
  }

  const roll = () => {
    const day = dayOf(now())
    if (state.day !== day) state = fresh(day)
  }
  const save = () => {
    if (!cfg.spendFile) return
    try {
      write(`${cfg.spendFile}.tmp`, JSON.stringify(state), 'utf8')
      rename(`${cfg.spendFile}.tmp`, cfg.spendFile)
    } catch {
      /* the in-memory count still holds for this run */
    }
  }

  return {
    counters,
    /**
     * Room for `units` more blocks? Returns a reservation or null, and counts
     * the refusal. Reserved money is held so two lines at once cannot both fit.
     */
    reserve(units) {
      roll()
      const cost = units * cfg.priceRub
      if (unknown || !cfg.dailyLimitRub || state.rub + pendingRub + cost > cfg.dailyLimitRub + 1e-9) {
        counters.blocked++
        return null
      }
      pendingRub += cost
      return { units, cost }
    },
    /** response.create has gone out: the money is spent, whatever happens next. */
    commit(r, chars) {
      pendingRub -= r.cost
      state.requests++
      state.chars += chars
      state.units += r.units
      state.rub += r.cost
      save()
    },
    /** Not sent after all (connection failed first). */
    release(r) {
      pendingRub -= r.cost
    },
    /** True once per day, the first time the cap is what stopped a line — for one clear log event. */
    noticeCapOnce() {
      roll()
      if (noticedDay === state.day) return false
      noticedDay = state.day
      return true
    },
    noteFailure: () => void counters.failed++,
    noteAbort: () => void counters.aborted++,
    noteFallback: () => void counters.fellBack++,
    snapshot: () => ({ ...state, ...counters, limit: cfg.dailyLimitRub ?? null, unknown }),
  }
}

/** One log line: counts and money, no text. */
export function describe(snap) {
  const money = `${snap.rub.toFixed(2)}${snap.limit ? ` of ${snap.limit}` : ''} RUB`
  return `${snap.requests} requests, ${snap.chars} chars, ${snap.units} units, ~${money} today; blocked ${snap.blocked}, failed ${snap.failed}, aborted ${snap.aborted}, fell back ${snap.fellBack}, cache hits ${snap.cacheHits}`
}

/** PCM16 little-endian mono as a WAV file the page's <audio> plays like Piper's. */
export function wavFromPcm16(pcm, rate, channels = 1) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * channels * 2, 28)
  header.writeUInt16LE(channels * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

export const realtimeUrl = (cfg) =>
  (cfg.wsUrl ? cfg.wsUrl.replace(/\/$/, '') + '/v1/realtime/openai' : 'wss://ai.api.cloud.yandex.net/v1/realtime/openai') +
  `?model=${encodeURIComponent(`gpt://${cfg.folderId}/speech-realtime-tts-live/latest`)}`

/**
 * One synthesis on its own socket, closed at the end however it ends.
 * Resolves with a WAV; rejects with AbortError (the signal fired) or YandexError.
 * `onSent` runs the moment response.create is written — the point of no refund.
 */
export function yandexSynthesize({ cfg, text, signal, onSent = () => {}, WebSocketImpl = WebSocket }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('aborted', 'AbortError'))
    const key = cfg.key()
    if (!key) return reject(new YandexError('no-config'))

    const chunks = []
    let settled = false
    let ws
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try {
        ws?.terminate?.()
      } catch {
        /* already closed */
      }
      fn(value)
    }
    const fail = (kind, status) => finish(reject, new YandexError(kind, status))
    const onAbort = () => finish(reject, new DOMException('aborted', 'AbortError'))
    const timer = setTimeout(() => fail('timeout'), cfg.timeoutMs)
    signal?.addEventListener('abort', onAbort)

    try {
      ws = new WebSocketImpl(realtimeUrl(cfg), { headers: { Authorization: `Api-Key ${key}` }, handshakeTimeout: cfg.timeoutMs })
    } catch {
      return fail('network')
    }

    ws.on('unexpected-response', (_req, res) => {
      const status = res?.statusCode ?? 0
      fail(status === 401 || status === 403 ? 'auth' : 'refused', status)
    })
    ws.on('error', () => fail('network'))
    ws.on('close', () => fail('closed'))
    // The line is sent only once the session has CONFIRMED our voice. Sent together with session.update (as before
    // 01.12.2026), response.create often ran on the session's defaults: measured, 2 lines of 3 came out with a different
    // sound (another voice/format) than the same line made after the confirmation — the voice «switching» mid-answer.
    let asked = false
    const ask = () => {
      if (asked) return
      asked = true
      try {
        ws.send(
          JSON.stringify({
            type: 'conversation.item.create',
            item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
          }),
        )
        ws.send(JSON.stringify({ type: 'response.create' }))
        onSent()
      } catch {
        fail('network')
      }
    }
    ws.on('open', () => {
      try {
        ws.send(
          JSON.stringify({
            type: 'session.update',
            session: {
              type: 'realtime',
              output_modalities: ['audio'],
              audio: { output: { format: { type: 'audio/pcm', rate: cfg.rate }, voice: cfg.voice, role: cfg.role } },
            },
          }),
        )
      } catch {
        fail('network')
      }
    })
    ws.on('message', (data) => {
      let msg
      try {
        msg = JSON.parse(data.toString())
      } catch {
        return fail('api')
      }
      // the session's own defaults are announced first (session.created / an echo of session.updated): wait for ours
      if (msg.type === 'session.updated' && !asked) {
        const out = msg.session?.audio?.output
        if (out?.voice === cfg.voice && (!out?.format?.rate || out.format.rate === cfg.rate)) ask()
        return
      }
      if (msg.type === 'response.output_audio.delta' && typeof msg.delta === 'string') {
        chunks.push(Buffer.from(msg.delta, 'base64'))
      } else if (msg.type === 'error') {
        fail('api')
      } else if (msg.type === 'response.done') {
        const pcm = Buffer.concat(chunks)
        if (pcm.length < 2) return fail('empty')
        finish(resolve, wavFromPcm16(pcm, cfg.rate))
      }
    })
  })
}

/**
 * The bounded audio cache. Least recently used goes first, by count and by
 * bytes; an entry older than a day is dropped; one larger than a quarter of the
 * byte budget is not kept. The key is a hash — the text itself is not stored.
 */
export function createLineCache(cfg, { now = () => Date.now() } = {}) {
  const entries = new Map() // key -> { wav, at }
  const pending = new Map() // key -> Promise<{ wav } | { error } | { stopped }>, a line being paid for right now
  let bytes = 0
  const stats = { hits: 0, stored: 0, evicted: 0 }
  const off = cfg.cacheBytes <= 0
  const drop = (key) => {
    const e = entries.get(key)
    if (!e) return
    bytes -= e.wav.length
    entries.delete(key)
  }
  return {
    pending,
    stats,
    /** Short enough to be worth keeping, and the cache is on. */
    wants: (text) => !off && text.length <= cfg.cacheMaxChars,
    keyFor: (text) =>
      createHash('sha256')
        .update(JSON.stringify(['speech-realtime-tts-live', cfg.folderId, cfg.voice, cfg.role, cfg.rate, text]))
        .digest('hex'),
    get(key) {
      const e = entries.get(key)
      if (!e) return null
      if (now() - e.at > CACHE_TTL_MS) {
        drop(key)
        return null
      }
      entries.delete(key) // most recently used last
      entries.set(key, e)
      stats.hits++
      return e.wav
    },
    /** Keep audio that arrived whole. Nothing else is ever offered. */
    set(key, wav) {
      if (off || !wav || wav.length <= 44 || wav.length > cfg.cacheBytes / 4) return false
      drop(key)
      entries.set(key, { wav, at: now() })
      bytes += wav.length
      stats.stored++
      while (entries.size > cfg.cacheEntries || bytes > cfg.cacheBytes) {
        drop(entries.keys().next().value)
        stats.evicted++
      }
      return true
    },
    snapshot: () => ({ entries: entries.size, bytes, maxBytes: cfg.cacheBytes, maxEntries: cfg.cacheEntries, ...stats }),
  }
}

/** Wait for `p`, or give up the moment `signal` fires. */
function untilStopped(p, signal) {
  if (!signal) return p
  if (signal.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException('aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => (signal.removeEventListener('abort', onAbort), resolve(v)),
      (e) => (signal.removeEventListener('abort', onAbort), reject(e)),
    )
  })
}

/**
 * A line, end to end. In order: the cache (free, and allowed when the cap is
 * spent), an identical line already being paid for (shared), then the real
 * thing — refuse what is too long or not affordable before anything is sent,
 * reserve the money, synthesise once. Never retries. Resolves to
 * { wav, source: 'cache' | 'yandex' }; throws YandexError('too-long' |
 * 'budget' | …) or AbortError.
 */
export async function speakLine({ cfg, budget, cache, text, signal, WebSocketImpl }) {
  const cacheable = Boolean(cache?.wants(text))
  const key = cacheable ? cache.keyFor(text) : ''
  if (cacheable) {
    const hit = cache.get(key)
    if (hit) {
      budget.counters.cacheHits++
      return { wav: hit, source: 'cache' }
    }
    const sharing = cache.pending.get(key)
    if (sharing) {
      // The same line is being paid for this moment: wait for it, do not pay twice.
      const got = await untilStopped(sharing, signal)
      if (got.wav) {
        budget.counters.cacheHits++
        return { wav: got.wav, source: 'cache' }
      }
      // It failed: this line fails the same way, with no second attempt. It was
      // only stopped: this one is a request of its own and goes on below.
      if (got.error) throw got.error
    }
  }
  if (text.length > cfg.maxChars) {
    budget.counters.blocked++
    throw new YandexError('too-long')
  }
  const reservation = budget.reserve(unitsFor(text))
  if (!reservation) throw new YandexError('budget')
  let settle
  if (cacheable) cache.pending.set(key, new Promise((resolve) => (settle = resolve)))
  let sent = false
  let outcome = { stopped: true }
  try {
    const wav = await yandexSynthesize({
      cfg,
      text,
      signal,
      WebSocketImpl,
      onSent: () => {
        sent = true
        budget.commit(reservation, text.length)
      },
    })
    if (cacheable) cache.set(key, wav)
    outcome = { wav }
    return { wav, source: 'yandex' }
  } catch (err) {
    if (err?.name === 'YandexError') outcome = { error: err }
    throw err
  } finally {
    if (!sent) budget.release(reservation)
    if (cacheable) {
      cache.pending.delete(key)
      settle(outcome)
    }
  }
}

/** The earlier entry point: the audio alone, no cache. Kept for callers that have none. */
export async function speakWithYandex({ cfg, budget, text, signal, WebSocketImpl }) {
  return (await speakLine({ cfg, budget, cache: null, text, signal, WebSocketImpl })).wav
}
