/**
 * Which engine speaks on /tts: Yandex LiveTTS (yandexTts.mjs) or the local Piper voice.
 *
 *   JARVIS_TTS_PROVIDER = piper (default) | yandex
 *
 *   piper   the local voice only; no speech request leaves this machine
 *   yandex  Yandex LiveTTS only
 *
 * `auto` is read as the default (piper). Anything else is not a provider and is said so at start-up.
 *
 * One provider, one voice. Nothing stands behind the chosen one: a line it cannot make is an error status, and the page
 * shows that line as text (web/src/lib/voiceLine.ts). A different voice taking over was heard as the assistant changing
 * into someone else.
 */

export const PROVIDERS = ['piper', 'yandex']

const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : '')

/** Settings from the environment. */
export function ttsConfig(env = process.env) {
  const asked = clean(env.JARVIS_TTS_PROVIDER)
  return {
    provider: asked === 'yandex' ? 'yandex' : 'piper',
    providerValid: asked === '' || asked === 'auto' || PROVIDERS.includes(asked),
  }
}

/** Who speaks a line: 'yandex', 'piper' or null (nobody can: the page shows text). */
export function chooseEngine(cfg, piperReady, yandexReady = false) {
  if (cfg.provider === 'yandex') return yandexReady ? 'yandex' : null
  return piperReady ? 'piper' : null
}

/**
 * The status for a line Yandex could not make, by the kind of failure (yandexTts.mjs). The page decides from it whether
 * asking again can help (voiceLine.ts): 5xx yes; the day's cap, a refused key or a line over the limit no.
 */
export function speechFailureStatus(kind) {
  if (kind === 'budget') return 429
  if (kind === 'too-long') return 413
  if (kind === 'auth') return 403
  return 503
}

/**
 * An AbortSignal that fires when the page has gone before the response was
 * finished — a stop closes the connection — so the paid request is dropped
 * with it. A response that ended normally does not abort anything.
 */
export function abortOnClose(res) {
  const ctl = new AbortController()
  res.once('close', () => {
    if (!res.writableFinished) ctl.abort()
  })
  return ctl.signal
}
