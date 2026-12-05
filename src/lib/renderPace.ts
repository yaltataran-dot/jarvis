/**
 * How hard the full scene may work on this machine.
 *
 * The page has one thread for the 3D scene and for everything else: the events of the voice, the microphone, the socket.
 * Where the scene is drawn without a real GPU a frame took 800 ms, the thread was never free, and a line of speech that had
 * been in hand for a moment reached `playing` five seconds later. So: first draw fewer pixels (DPR, the bloom's own
 * resolution), and if a frame still costs too much, leave the thread free between frames. No effect and no animation is
 * taken away, and a machine that keeps up (a frame within BUDGET_MS) is drawn exactly as before.
 */
export type PaceTier = { dpr: number; bloom: number }

export const TIERS: readonly PaceTier[] = [
  { dpr: 2, bloom: 0.5 },
  { dpr: 1, bloom: 0.5 },
  { dpr: 0.75, bloom: 0.35 },
  { dpr: 0.5, bloom: 0.25 },
]
/** Above this a frame costs too much: one more step down, and rests between frames. */
export const BUDGET_MS = 50
/** This far over, stepping down one at a time would be seconds of a stuck page: straight to the last step. */
export const FAR_OVER_MS = 200
/** Frames to judge by, and to ignore after a step while the buffers are made again. */
export const JUDGE_FRAMES = 3
export const SETTLE_FRAMES = 2
/**
 * A step back up, only after this long well inside the budget. A screen's refresh sets the floor of a frame's cost (16.7 ms
 * at 60 Hz, 33 at half rate is already slow), so the mark is above it: below that a machine that once stumbled never got its
 * sharpness back. A step up that does not hold makes the next wait twice as long.
 */
export const UP_AFTER_MS = 20_000
export const UP_BELOW_MS = BUDGET_MS / 2
export const UP_HOLDS_MS = 10_000
export const MAX_UP_AFTER_MS = 5 * 60_000
/** The rest after a frame, as a share of its cost: 1 leaves the thread free half of the time. */
export const REST_SHARE = 1
export const MAX_REST_MS = 1000
/** The longest the next frame waits for a line of speech to start. The scene goes on after it, whatever the audio does. */
export const SPEECH_HOLD_MS = 400

export type Pace = {
  tier: number
  costMs: number
  restMs: number
  /** While a line of speech is starting, a machine that needs rests gives the thread to it. Until this time. */
  holdUntil: number
  hold: (ms: number, now: number) => void
  release: () => void
  /** Frames judged so far: what tells a drawing scene from a stopped one. */
  frames: number
  /** One frame has been drawn at this cost. Says whether the tier changed. */
  frame: (costMs: number, now: number) => boolean
}

export function createPace(): Pace {
  let over = 0
  let settle = 0
  let underSince = 0
  let upAfter = UP_AFTER_MS
  let steppedUpAt = 0
  const pace: Pace = {
    tier: 0,
    costMs: 0,
    restMs: 0,
    frames: 0,
    holdUntil: 0,
    // Only where frames are already rested: a machine that keeps up draws straight through.
    hold(ms, now) {
      pace.holdUntil = pace.restMs > 0 ? now + ms : 0
    },
    release() {
      pace.holdUntil = 0
    },
    frame(costMs, now) {
      pace.frames++
      if (settle > 0) {
        settle--
        return false
      }
      // Smoothed for the rest; the step is judged on whole frames in a row, so one long frame (a collection) moves nothing.
      pace.costMs = pace.costMs ? pace.costMs + (costMs - pace.costMs) * 0.4 : costMs
      const cost = pace.costMs
      pace.restMs = cost > BUDGET_MS ? Math.min(MAX_REST_MS, cost * REST_SHARE) : 0
      const last = TIERS.length - 1
      if (costMs > BUDGET_MS) {
        underSince = 0
        if (++over < JUDGE_FRAMES || pace.tier === last) return false
        over = 0
        settle = SETTLE_FRAMES
        if (steppedUpAt && now - steppedUpAt < UP_HOLDS_MS) upAfter = Math.min(MAX_UP_AFTER_MS, upAfter * 2)
        steppedUpAt = 0
        pace.tier = costMs > FAR_OVER_MS ? last : pace.tier + 1
        pace.costMs = 0
        return true
      }
      over = 0
      if (cost >= UP_BELOW_MS || pace.tier === 0) {
        underSince = 0
        return false
      }
      if (!underSince) underSince = now
      if (now - underSince < upAfter) return false
      underSince = 0
      steppedUpAt = now
      settle = SETTLE_FRAMES
      pace.tier--
      pace.costMs = 0
      return true
    },
  }
  return pace
}

/** The one full scene of the page, and what the diagnostics and the test stand read. */
export const scenePace = createPace()
if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__pace = scenePace
}
