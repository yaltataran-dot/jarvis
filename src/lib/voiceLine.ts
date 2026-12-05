/**
 * Getting one line of speech from the bridge, and what happens when it cannot be had.
 *
 * There is one voice. A line it cannot make is tried a bounded number of times and then left unspoken, its words on the
 * screen: no other engine takes over, not for one line and not for the rest of an answer. Two voices taking turns is
 * worse than a pause.
 *
 * After a line is lost the voice rests: for COOLDOWN_MS lines are not even asked for, so an answer does not stall on
 * every sentence of an outage. The first line after that is asked once. If it comes back the voice is up again, by
 * itself, with no reload. A line lost in the meantime stays lost: it is on the screen, and is never said late.
 */

export const LINE_ATTEMPTS = 3
export const RETRY_PAUSE_MS = [500, 1500]
export const ATTEMPT_TIMEOUT_MS = 12_000
/** The most one line may hold the queue, whatever the attempts do. */
export const LINE_DEADLINE_MS = 20_000
export const COOLDOWN_MS = 15_000

export type LineAttempt =
  | { ok: true; url: string }
  /** `retry`: asking again may help. `outage`: the voice itself is in trouble, not merely this line. */
  | { ok: false; retry: boolean; outage: boolean }

/** What a failed status from /tts means (the statuses are set in bridge/ttsProvider.mjs). */
export function failureOfStatus(status: number): Extract<LineAttempt, { ok: false }> {
  if (status >= 500) return { ok: false, retry: true, outage: true }
  // The day's cap, a refused key: real, and not cured by asking again in a second.
  if (status === 429 || status === 401 || status === 403) return { ok: false, retry: false, outage: true }
  // This line is at fault (too long, malformed); the next one may be fine.
  return { ok: false, retry: false, outage: false }
}

type Options = {
  attempt: (text: string, signal: AbortSignal) => Promise<LineAttempt>
  /** The voice has come back, or a line was heard. */
  onUp?: () => void
  discard?: (url: string) => void
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  later?: (fn: () => void, ms: number) => () => void
}

const sleepFor = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })

const laterBy = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms)
  return () => clearTimeout(timer)
}

export function createVoiceLines({
  attempt,
  onUp = () => {},
  discard = () => {},
  now = () => Date.now(),
  sleep = sleepFor,
  later = laterBy,
}: Options) {
  let down = false
  let askAgainAt = 0

  /** One attempt, given up on at its deadline; `signal` ends it at once. */
  const timedAttempt = async (text: string, signal: AbortSignal, ms: number): Promise<LineAttempt> => {
    const ctl = new AbortController()
    const cut = () => ctl.abort()
    signal.addEventListener('abort', cut, { once: true })
    const cancelTimer = later(cut, ms)
    try {
      return await attempt(text, ctl.signal)
    } finally {
      cancelTimer()
      signal.removeEventListener('abort', cut)
    }
  }

  return {
    /** Nothing would be asked for right now: the line is going to the screen only. */
    resting: () => down && now() < askAgainAt,
    isDown: () => down,

    /**
     * The audio for a line, or null when it stays unspoken.
     * @param onTrouble called at the first failed attempt: nothing is coming out while this goes on.
     */
    async fetch(text: string, signal: AbortSignal, onTrouble: () => void = () => {}): Promise<string | null> {
      if (signal.aborted || (down && now() < askAgainAt)) return null
      const tries = down ? 1 : LINE_ATTEMPTS
      const deadline = now() + LINE_DEADLINE_MS
      let outage = false
      for (let i = 0; i < tries; i++) {
        if (i) {
          await sleep(RETRY_PAUSE_MS[i - 1] ?? 0, signal)
          if (signal.aborted) return null
        }
        const left = deadline - now()
        if (left <= 0) break
        const got = await timedAttempt(text, signal, Math.min(ATTEMPT_TIMEOUT_MS, left))
        if (signal.aborted) {
          // Too late: stopped while it was on its way. Never played, not then and not later.
          if (got.ok) discard(got.url)
          return null
        }
        if (got.ok) {
          down = false
          onUp()
          return got.url
        }
        outage ||= got.outage
        onTrouble()
        if (!got.retry) break
      }
      if (outage) {
        down = true
        askAgainAt = now() + COOLDOWN_MS
      }
      return null
    },
  }
}
