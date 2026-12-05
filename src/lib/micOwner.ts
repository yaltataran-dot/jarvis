/**
 * Which JARVIS has the microphone, when more than one is open.
 *
 * The same assistant now runs in two places — his own page and the round
 * emblem in the Юг-Трансфер panel (`/?embed=core`) — and the user may have
 * several tabs of either. Each of them opening the microphone would hear
 * every phrase two or three times over and answer it in as many voices. So
 * the microphone belongs to one: the one the user activated last (started,
 * clicked, pressed a key in). The others keep their bridge and their screen
 * but stop listening, and say where the microphone went.
 *
 * Every instance that has been activated holds a Web Lock named after when it
 * was activated: `jarvis-mic:<time>:<id>`. The owner is the holder of the
 * latest one. A lock is released by the browser when its tab closes, crashes
 * or is discarded — nothing has to send a goodbye — so when the owner goes,
 * the instance activated before it takes the microphone back on its own. A
 * BroadcastChannel only says "look again" so that happens at once; a slow
 * poll catches a tab that died without a word.
 *
 * Without Web Locks (an insecure context: a LAN address over plain http) there
 * is nothing to coordinate with, and the instance behaves as the only one
 * once activated, as before this file existed.
 */

export type HeldLock = { name?: string }

/** The part of `navigator.locks` used here; tests pass a fake. */
export type Locks = {
  request: (name: string, callback: () => Promise<void>) => Promise<unknown>
  query: () => Promise<{ held?: HeldLock[] }>
}

/** The part of a BroadcastChannel used here. */
export type Channel = {
  postMessage: (message: unknown) => void
  addEventListener: (type: 'message', listener: (e: { data: unknown }) => void) => void
  close: () => void
}

type Timers = {
  setInterval: (fn: () => void, ms: number) => unknown
  clearInterval: (t: unknown) => void
}

const PREFIX = 'jarvis-mic:'
const NAME = /^jarvis-mic:(\d+):(.+)$/

/** How often a tab that may have died without a word is looked for. */
export const OWNER_POLL_MS = 1500

export const lockName = (at: number, id: string): string => `${PREFIX}${at}:${id}`

/** The owner among the held lock names: the latest activation, ties broken by id. */
export function ownerOf(names: Array<string | undefined>): string | null {
  let best: { at: number; id: string } | null = null
  for (const n of names) {
    const m = n ? NAME.exec(n) : null
    if (!m) continue
    const c = { at: Number(m[1]), id: m[2] }
    if (!best || c.at > best.at || (c.at === best.at && c.id > best.id)) best = c
  }
  return best?.id ?? null
}

export type MicOwner = {
  /** This instance was activated: it takes the microphone. Resolves once that is settled. */
  claim: () => Promise<void>
  /** Whether this instance has the microphone now. */
  owns: () => boolean
  /** Whether another instance has the microphone now (looked up, not remembered). */
  elsewhere: () => Promise<boolean>
  /** Let the microphone go for good: the page is coming down. */
  close: () => void
}

export function createMicOwner(o: {
  id: string
  locks: Locks | null
  channel: Channel | null
  /** Called when this instance gains or loses the microphone, never twice the same. */
  onChange: (owns: boolean) => void
  now?: () => number
  timers?: Timers
  pollMs?: number
}): MicOwner {
  const now = o.now ?? Date.now
  const timers = o.timers ?? (globalThis as unknown as Timers)
  let owns = false
  let closed = false
  /** The lock this instance holds. */
  let held: { release: () => void; gone: Promise<unknown> } | null = null
  /** Claims one after another, so a quick second one cannot strand the first one's lock. */
  let claiming: Promise<void> = Promise.resolve()
  /** The time of the last claim, so two claims in one millisecond still order. */
  let lastAt = 0
  /** Moves on every look, so an older answer arriving late is dropped. */
  let looks = 0
  let poll: unknown = null

  const set = (next: boolean) => {
    if (next === owns || closed) return
    owns = next
    o.onChange(next)
  }

  const holder = async (): Promise<string | null> => {
    const q = await o.locks!.query()
    return ownerOf((q.held ?? []).map((l) => l.name))
  }

  const look = async () => {
    if (!o.locks || closed) return
    const mine = ++looks
    let who: string | null
    try {
      who = await holder()
    } catch {
      return
    }
    if (mine === looks) set(who === o.id)
  }

  /**
   * Holds `name` until `release` is called (or the tab goes). `gone` settles
   * once the browser has let it go — only then may the others be told.
   */
  const hold = (name: string) =>
    new Promise<{ release: () => void; gone: Promise<unknown> }>((got) => {
      let gone: (v?: unknown) => void = () => {}
      const released = new Promise((r) => (gone = r))
      o.locks!.request(name, () => new Promise<void>((done) => got({ release: done, gone: released }))).then(gone, gone)
    })

  o.channel?.addEventListener('message', (e) => {
    // Another instance claimed, or another instance went: look again. Without
    // locks only a claim is news — someone else took it.
    if (o.locks) void look()
    else if ((e.data as { t?: string } | null)?.t === 'claim') set(false)
  })

  if (o.locks) poll = timers.setInterval(() => void look(), o.pollMs ?? OWNER_POLL_MS)

  return {
    claim() {
      const run = async () => {
        if (closed) return
        lastAt = Math.max(now(), lastAt + 1)
        if (!o.locks) {
          o.channel?.postMessage({ t: 'claim' })
          set(true)
          return
        }
        const previous = held
        held = await hold(lockName(lastAt, o.id))
        previous?.release()
        o.channel?.postMessage({ t: 'claim' })
        await look()
      }
      claiming = claiming.then(run, run)
      return claiming
    },
    owns: () => owns,
    async elsewhere() {
      if (!o.locks) return false
      try {
        const who = await holder()
        return who !== null && who !== o.id
      } catch {
        return false
      }
    },
    close() {
      if (closed) return
      closed = true
      if (poll !== null) timers.clearInterval(poll)
      const last = held
      held = null
      last?.release()
      // Told once the lock is really gone, or the others would look too soon
      // and still see it; a page unloading may not get that far, and then the
      // others' poll finds it.
      void (last?.gone ?? Promise.resolve()).then(() => {
        o.channel?.postMessage({ t: 'bye' })
        o.channel?.close()
      })
    },
  }
}

/** The browser's own locks and channel, where it has them. */
export function browserMicOwner(onChange: (owns: boolean) => void): MicOwner {
  const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
  const locks = (globalThis.navigator as (Navigator & { locks?: Locks }) | undefined)?.locks ?? null
  let channel: Channel | null = null
  try {
    channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('jarvis-mic') : null
  } catch {
    channel = null
  }
  return createMicOwner({ id, locks, channel, onChange })
}
