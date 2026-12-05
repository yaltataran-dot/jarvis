/**
 * The voice's spectrum, for the wave round the logo at the centre of the
 * reactor (scene/Core.tsx).
 *
 * Only real analyser data ever lands here: the microphone's (lib/audio.ts)
 * while he listens, his own output's (lib/tts.ts) while he speaks. A voice
 * with no analyser behind it — the browser's speechSynthesis, which exposes
 * no audio — publishes nothing, and the wave stays flat rather than being
 * faked. `live` says which of the two it is.
 *
 * Written once a frame by App.tsx's level pump, read by the scene in its own
 * frame loop: plain module state, never React state.
 */

/** Bands round the circle (mirrored, so the wave has no seam). */
export const BANDS = 24

/**
 * Past about 9 kHz there is little of a voice: bin 96 of a 512-point FFT at
 * 48 kHz. A 256-point FFT (his output's) reaches it at bin 48.
 */
export const TOP_BIN_512 = 96
export const TOP_BIN_256 = 48
/** The lowest bins are rumble and mains hum. */
const LOW_BIN = 2

/**
 * getByteFrequencyData is already in decibels: 0..255 spans the analyser's
 * -100..-30 dB. A quiet room sits under the floor (about -79 dB) and a voice
 * close to the microphone reaches the top (about -40 dB). A plain gain on the
 * bytes, as the first version had, held every band of a real voice at 1 —
 * a flat crown rather than a spectrum (seen with recorded speech fed in as the
 * microphone).
 */
const FLOOR = 0.3
const SPAN = 0.55

/**
 * Fold one analyser frame (getByteFrequencyData) into `out`, 0..1 per band.
 * Bands are spaced quadratically, so the voice's low end gets more of the
 * circle than the hiss above it.
 */
export function fold(bins: ArrayLike<number>, out: Float32Array, topBin = TOP_BIN_512): void {
  const top = Math.min(topBin, bins.length)
  for (let b = 0; b < out.length; b++) {
    const from = LOW_BIN + Math.floor(((b / out.length) ** 2) * (top - LOW_BIN))
    const to = Math.max(from + 1, LOW_BIN + Math.floor((((b + 1) / out.length) ** 2) * (top - LOW_BIN)))
    let sum = 0
    let n = 0
    for (let i = from; i < to && i < bins.length; i++) {
      sum += bins[i]
      n++
    }
    const v = n ? (sum / n / 255 - FLOOR) / SPAN : 0
    out[b] = Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0))
  }
}

/** Rises with the voice, falls a little slower — a wave, not a flicker. */
export const RISE = 18
export const FALL = 7

/** One step of the shown bands towards `target`. */
export function settle(shown: Float32Array, target: Float32Array, dt: number): void {
  for (let i = 0; i < shown.length; i++) {
    const want = target[i] ?? 0
    const k = Math.min(1, dt * (want > shown[i] ? RISE : FALL))
    shown[i] += (want - shown[i]) * k
  }
}

/** The output's analyser, while a voice with one is playing. */
type Source = (out: Float32Array) => void
let output: Source | null = null

/**
 * Called by the speaker that owns an analyser when it starts playing; the
 * returned function withdraws it, and only it — a later sentence that has
 * already taken over is not cut off by the end of the one before.
 */
export function publishOutput(read: Source): () => void {
  output = read
  return () => {
    if (output === read) output = null
  }
}

/** Fill `out` from his output; false when nothing real is playing. */
export function readOutput(out: Float32Array): boolean {
  if (!output) return false
  output(out)
  return true
}

/** What the scene reads: the bands, and whether they come from a real signal. */
export const spectrum = { bands: new Float32Array(BANDS), live: false }

const target = new Float32Array(BANDS)

/**
 * The pump's frame: `source` fills `target` and says whether it had a real
 * signal. Without one the shown bands fall to nothing.
 */
export function pumpSpectrum(source: (out: Float32Array) => boolean, dt: number): void {
  const live = source(target)
  if (!live) target.fill(0)
  spectrum.live = live
  settle(spectrum.bands, target, dt)
}
