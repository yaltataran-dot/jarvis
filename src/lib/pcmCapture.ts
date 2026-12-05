import { getMic } from './audio'
import { startContext, within } from './audioStart'
import { FRAME_SAMPLES, PCM_RATE, createDownsampler, createFramer, floatToPcm16 } from './pcm'
import { trace } from './trace'

/**
 * The shared microphone as 100 ms frames of 16 kHz PCM16.
 *
 * The stream comes from getMic() — the one the level meter, the VAD and the
 * clap detector already use. A second getUserMedia makes Chrome drop the
 * first stream, so this never opens one.
 */

/**
 * A context made and resumed inside the user's own touch, for the next capture.
 *
 * The capture's context used to be made only once the recogniser's session was
 * up — a second or more after the touch, after the awaits for the microphone
 * and the socket — and every automatic restart (the page coming back, the
 * swap back from the browser's recogniser) made one with no touch at all. A
 * phone would not start those, and the loop sat deaf. Made here, synchronously
 * in the touch, the context is started while the browser still counts the
 * gesture; the next capture takes it.
 */
let primed: AudioContext | null = null

/** Call synchronously from a user gesture (the start button, the tap restart). */
export function primeCapture(): void {
  try {
    if (!primed || primed.state === 'closed') primed = new AudioContext()
    void primed.resume().catch(() => {})
  } catch {
    primed = null
  }
}

/** The primed context, once: a capture owns (and closes) the context it takes. */
function takeContext(): AudioContext {
  const p = primed
  primed = null
  return p && p.state !== 'closed' ? p : new AudioContext()
}

/**
 * For the diagnostics: what the last capture's context said when it started or
 * failed, and how far it got. Steps, states, counts and times only — never
 * audio. On `window.__capture`; each step is also a trace (VITE_TRACE=1).
 */
export const captureDiag = {
  lastState: '',
  primedUsed: false,
  stall: '',
  /** Which capture this is, counted from page load. */
  n: 0,
  /** The last step reached: mic, context, worklet, resumed, graph, audio, failed, stopped. */
  step: '',
  sampleRate: 0,
  /** How long addModule() took — or, after a stall, how long until it settled at all (-1: not yet). */
  workletMs: -1,
  firstBlockMs: -1,
  blocks: 0,
  lastBlockAt: 0,
}

if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__capture = captureDiag
}

const errName = (err: unknown) => (err as Error)?.name || 'unknown'

/** No audio from a running capture for this long, and it is looked at. */
export const STALL_MS = 4000

/** Why a running capture gave up: the audio is held (a touch is needed), or the microphone stopped feeding it. */
export type CaptureStall = 'audio-blocked' | 'audio-stalled'

/**
 * `onStall` is called once if the capture stops delivering mid-session: the
 * system suspended its context and it will not resume (`audio-blocked`), or
 * the microphone's track ended — a call, another app — and what reaches the
 * recogniser is silence it would wait on for ever (`audio-stalled`).
 */
export async function startPcmCapture(onFrame: (frame: ArrayBuffer) => void, onStall?: (why: CaptureStall) => void): Promise<{ stop: () => void }> {
  const n = ++captureDiag.n
  const t0 = Date.now()
  const at = (step: string) => (captureDiag.step = step)
  Object.assign(captureDiag, { step: '', stall: '', sampleRate: 0, workletMs: -1, firstBlockMs: -1, blocks: 0, lastBlockAt: 0 })
  const stream = await getMic()
  const tracks = stream.getAudioTracks()
  at('mic')
  trace('capture:mic', { n, ms: Date.now() - t0, tracks: tracks.length, live: tracks.every((t) => t.readyState === 'live') })
  captureDiag.primedUsed = primed !== null && primed.state !== 'closed'
  const ctx = takeContext()
  captureDiag.sampleRate = ctx.sampleRate
  at('context')
  trace('capture:context', { n, state: ctx.state, primed: captureDiag.primedUsed, rate: ctx.sampleRate })
  try {
    // Both bounded: either could wait for ever, and the session would sit open
    // and deaf with nothing reported — see audioStart.ts.
    const tw = Date.now()
    const loading = ctx.audioWorklet.addModule('/pcm-worklet.js')
    // Traced when it settles, even after the bound gave up on it: a stalled
    // worklet that was only slow is told apart from one that never loaded.
    loading.then(
      () => {
        captureDiag.workletMs = Date.now() - tw
        trace('capture:worklet-settled', { n, ok: true, ms: Date.now() - tw, state: ctx.state })
      },
      (err: unknown) => trace('capture:worklet-settled', { n, ok: false, ms: Date.now() - tw, err: errName(err), state: ctx.state }),
    )
    await within(loading, 'worklet')
    at('worklet')
    const tr = Date.now()
    await startContext(ctx)
    at('resumed')
    trace('capture:resumed', { n, ms: Date.now() - tr, state: ctx.state })
  } catch (err) {
    captureDiag.lastState = ctx.state
    trace('capture:failed', { n, after: captureDiag.step, err: errName(err), step: (err as { step?: string }).step ?? '', state: ctx.state, ms: Date.now() - t0 })
    at('failed')
    void ctx.close()
    throw err
  }
  captureDiag.lastState = ctx.state
  let source: MediaStreamAudioSourceNode
  let tap: AudioWorkletNode
  try {
    source = ctx.createMediaStreamSource(stream)
    tap = new AudioWorkletNode(ctx, 'pcm-tap', { numberOfOutputs: 1, outputChannelCount: [1] })
  } catch (err) {
    trace('capture:failed', { n, after: 'graph', err: errName(err), state: ctx.state, ms: Date.now() - t0 })
    at('failed')
    void ctx.close()
    throw err
  }
  at('graph')
  trace('capture:graph', { n, state: ctx.state })
  // A worklet that feeds nothing may not be run; a silent sink keeps it pulled.
  const sink = ctx.createGain()
  sink.gain.value = 0
  const down = createDownsampler(ctx.sampleRate, PCM_RATE)
  const framer = createFramer(FRAME_SAMPLES)
  let lastAudio = Date.now()
  tap.port.onmessage = (e: MessageEvent<Float32Array>) => {
    lastAudio = Date.now()
    captureDiag.lastBlockAt = lastAudio
    if (captureDiag.n === n && captureDiag.blocks++ === 0) {
      captureDiag.firstBlockMs = lastAudio - t0
      at('audio')
      trace('capture:first-block', { n, ms: lastAudio - t0 })
    }
    for (const f of framer.push(floatToPcm16(down.push(e.data)))) {
      const bytes = new ArrayBuffer(f.byteLength)
      new Int16Array(bytes).set(f)
      onFrame(bytes)
    }
  }
  source.connect(tap)
  tap.connect(sink)
  sink.connect(ctx.destination)

  // The watch over a running capture. Silence still arrives as frames, so no
  // frames means the context stopped; an ended track means the microphone did.
  let stopped = false
  let checking = false
  const giveUp = (why: CaptureStall) => {
    if (stopped) return
    clearInterval(watch)
    captureDiag.lastState = ctx.state
    captureDiag.stall = why
    trace('capture:stall', { n, why, state: ctx.state, blocks: captureDiag.blocks, idleMs: Date.now() - lastAudio })
    onStall?.(why)
  }
  const watch = setInterval(() => {
    if (stopped || checking) return
    if (stream.getAudioTracks().every((t) => t.readyState !== 'live')) return giveUp('audio-stalled')
    if (Date.now() - lastAudio < STALL_MS) return
    checking = true
    // Suspended by the system (the audio taken for a moment, the page coming
    // back): asked once to resume, bounded; held, it is the touch's to start.
    startContext(ctx).then(
      () => {
        const since = lastAudio
        setTimeout(() => {
          checking = false
          if (lastAudio === since && Date.now() - lastAudio >= STALL_MS) giveUp('audio-stalled')
        }, STALL_MS)
      },
      () => giveUp('audio-blocked'),
    )
  }, 1000)

  return {
    stop: () => {
      if (!stopped) trace('capture:stop', { n, blocks: captureDiag.n === n ? captureDiag.blocks : -1, idleMs: Date.now() - lastAudio })
      if (captureDiag.n === n) captureDiag.step = 'stopped'
      stopped = true
      clearInterval(watch)
      tap.port.onmessage = null
      try {
        source.disconnect()
        tap.disconnect()
        sink.disconnect()
      } catch {
        /* already disconnected */
      }
      // Closes this context only; the shared stream and its tracks stay open.
      void ctx.close()
    },
  }
}
