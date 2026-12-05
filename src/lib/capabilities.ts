import { BACKEND, BRIDGE_HTTP_URL } from '../config'

/**
 * What speech engines are actually available, decided once at boot.
 *
 * The whole point is that the app runs for anyone. A student who has done
 * nothing but install Claude Code and log in gets the browser's own speech
 * recognition and voice — no keys, no accounts, it just works. With the bridge
 * configured they get a better voice (Yandex LiveTTS, or the local Piper voice)
 * and, with a Scribe or Deepgram key, better recognition, automatically, with no
 * flag to set. This module is how the rest of the app learns which of those
 * worlds it is in, so voice.ts and tts.ts never have to guess.
 *
 * The premium paths all live behind the bridge — it holds the keys and makes
 * the calls, so the browser never sees a secret. In direct mode (no bridge)
 * only a key baked into the bundle could reach a speech service, and that is not
 * a path worth encouraging, so direct mode is treated as browser-only.
 */

export type Capabilities = {
  /** ElevenLabs speech-to-text (Scribe) is reachable via the bridge. */
  stt: boolean
  /** ...and can hand out a single-use token for realtime Scribe (scribe_v2_realtime). */
  sttRealtime: boolean
  /** Which engine does realtime recognition: Deepgram or ElevenLabs Scribe, or none. */
  sttEngine: 'deepgram' | 'elevenlabs' | null
  /** The bridge can speak — Yandex LiveTTS, or a local Piper voice. */
  tts: boolean
  /** Which engine is behind `tts`, as asked first: a line may still fall back to Piper (x-jarvis-tts). */
  ttsEngine: 'piper' | 'yandex' | null
  /** Installed Piper voices, best first. Empty when Yandex speaks. */
  voices: string[]
  /** The Piper voice the bridge uses when none is asked for. */
  voice: string | null
}

const NONE: Capabilities = { stt: false, sttRealtime: false, sttEngine: null, tts: false, ttsEngine: null, voices: [], voice: null }

/** Browser-only until the probe says otherwise. Safe default: the app works. */
let current: Capabilities = NONE
let probed = false
/** The bridge has answered at least once, so `current` says what it can do rather than that nothing is known. */
let answered = false
export const bridgeAnswered = () => answered

/** The last known capabilities. Read synchronously by the voice and speech
 *  layers; accurate once `probeCapabilities` has resolved during boot. */
export function caps(): Capabilities {
  return current
}

export function capabilitiesProbed(): boolean {
  return probed
}

/**
 * Ask the bridge what it can do, once. Called during the boot sequence, before
 * the voice loop starts, so the first "Hey Jarvis" already uses the right
 * engine. Never throws: a failed probe simply leaves the last known answer in
 * place, which is the correct behaviour when the bridge is unreachable.
 */
export function probeCapabilities(): Promise<Capabilities> {
  // Callers that overlap share one request. The greeting and the boot screen
  // both ask at power-up; with a request each, one could time out under the
  // start-up load while the other succeeded, and the two disagreed about which
  // voice was in use.
  inflight ??= probe().finally(() => {
    inflight = null
  })
  return inflight
}

let inflight: Promise<Capabilities> | null = null

/**
 * Why no model can answer, as the bridge says now: a sentence, or null while one can.
 * Undefined when the bridge did not answer, which says nothing about the model.
 */
export async function probeModel(): Promise<string | null | undefined> {
  try {
    const res = await fetch(`${BRIDGE_HTTP_URL}/health`, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) return undefined
    const h = (await res.json()) as { model?: { available?: boolean; message?: string } }
    if (!h.model) return null
    return h.model.available === false ? (h.model.message ?? null) : null
  } catch {
    return undefined
  }
}

async function probe(): Promise<Capabilities> {
  if (BACKEND !== 'bridge') {
    // No bridge to ask. Direct mode has no server-side speech, so browser only.
    current = NONE
    probed = true
    return current
  }
  // A page still loading its 3D scene can miss one deadline. Taken for «no voice on the bridge», that was a greeting in
  // the browser's own voice and the real one from then on.
  // It answered before and not now: what it said then still holds, and the speaker keeps to it. So `answered` is never
  // taken back, not even while this asks: for that moment a bridge with no voice read as one not yet heard from.
  let heard = false
  for (let attempt = 0; attempt < PROBE_TRIES && !heard; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, PROBE_PAUSE_MS))
    heard = await probeOnce()
  }
  probed = true
  note('probe done')
  return current
}

const PROBE_TRIES = 3
const PROBE_PAUSE_MS = 1000

/** The test stand's view of what is known and when it changed. Only in a development build. */
const seen: unknown[] = []
const note = (why: string) => {
  if (!import.meta.env.DEV || typeof window === 'undefined') return
  seen.push({ at: Math.round(performance.now()), why, answered, tts: current.tts, engine: current.ttsEngine })
  ;(window as unknown as Record<string, unknown>).__caps = { answered: () => answered, tts: () => current.tts, seen }
}

async function probeOnce(): Promise<boolean> {
  try {
    const res = await fetch(`${BRIDGE_HTTP_URL}/health`, {
      signal: AbortSignal.timeout(3000),
    })
    if (res.ok) {
      // Read first: the deadline covers the body too, and on a page busy with its 3D scene it can pass there. «It
      // answered» with nothing read was «it has no voice»: every answer text-only until the next reload.
      const h = (await res.json()) as Partial<Capabilities>
      const tts = Boolean(h.tts)
      current = {
        stt: Boolean(h.stt),
        // An older bridge has no token endpoint and does not report this.
        sttRealtime: Boolean(h.sttRealtime),
        // An older bridge reports only sttRealtime, and then it was Scribe.
        sttEngine: h.sttEngine === 'deepgram' ? 'deepgram' : h.sttRealtime ? 'elevenlabs' : null,
        tts,
        // An older bridge reports only the booleans: read as the local voice.
        ttsEngine: tts ? (h.ttsEngine === 'yandex' ? 'yandex' : 'piper') : null,
        voices: Array.isArray(h.voices) ? h.voices.filter((v) => typeof v === 'string') : [],
        voice: typeof h.voice === 'string' ? h.voice : null,
      }
      answered = true
      note('health ok')
      return true
    }
  } catch {
    note('health failed')
    // Bridge down or slow: `answered` stays as it was, and the speaker does not take this for an answer (tts.ts).
  }
  return false
}

/** A short human label for the HUD: what voice stack is actually in play. */
export function engineLabel(): string {
  const c = current
  const heard = c.sttEngine === 'deepgram' ? 'Deepgram' : c.stt ? 'Scribe' : ''
  const spoken = c.ttsEngine === 'yandex' ? 'Yandex' : c.ttsEngine === 'piper' ? 'Piper' : ''
  if (heard && spoken) return `${heard} + ${spoken}`
  if (spoken) return `${spoken} voice`
  if (heard) return heard
  return 'browser speech'
}
