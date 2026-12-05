/**
 * Background results, told by voice without being asked.
 *
 * The agents hub runs jobs for JARVIS's helper agents (Codex and any other) on its own: the answer of the turn that started
 * a job only says it was handed over. When a job is over, the bridge sends a notice `{id, text}`; this queue says it in the
 * next quiet moment — he stands by (no conversation), nobody speaks, no question is in flight, this tab owns the microphone,
 * and it has stayed so for QUIET_MS — and then tells the bridge it was said (`ack`), which marks it told for every page.
 *
 * Never over the user: a notice that was cut (the user spoke, a turn began) is said again at the next quiet moment, at most
 * MAX_TRIES times. The same notice twice is one: a notice already told here, or told by another page (`drop`), is ignored.
 * One at a time, oldest first.
 */

export type Notice = { id: string; text: string }

export type NoticeDeps = {
  /** He stands by: no one speaks, no question in flight, this tab owns the microphone, the bridge is connected. */
  quiet: () => boolean
  /** Say it. True when it was heard to the end, false when it was cut. */
  speak: (text: string) => Promise<boolean>
  /** It was said: the bridge marks it told (and tells the other pages). */
  ack: (id: string) => void
  log?: (step: string, info?: Record<string, string | number | boolean>) => void
  now?: () => number
}

/** How long the quiet must last before he speaks: a pause, not the half-second between two of the user's phrases. */
export const QUIET_MS = 1500
/** A notice cut this many times is given up as told: the user is busy, and it must not come back forever. */
export const MAX_TRIES = 3

export function createNotices(d: NoticeDeps) {
  const now = d.now ?? (() => Date.now())
  const queue: Array<Notice & { tries: number }> = []
  const told = new Set<string>()
  let quietSince: number | null = null
  let speaking = false

  const add = (n: Notice) => {
    if (!n.id || !n.text || told.has(n.id) || queue.some((x) => x.id === n.id)) return
    queue.push({ id: n.id, text: n.text, tries: 0 })
    d.log?.('notice:queued', { id: n.id })
  }
  const drop = (id: string) => {
    told.add(id)
    const at = queue.findIndex((x) => x.id === id)
    if (at >= 0) {
      queue.splice(at, 1)
      d.log?.('notice:dropped', { id })
    }
  }

  /** One look, every half second or so: speaks the oldest notice once the quiet has lasted. */
  const tick = async (): Promise<void> => {
    if (speaking) return
    if (!queue.length || !d.quiet()) {
      quietSince = null
      return
    }
    const t = now()
    if (quietSince === null) {
      quietSince = t
      return
    }
    if (t - quietSince < QUIET_MS) return
    const n = queue[0]
    speaking = true
    n.tries++
    let heard = false
    try {
      d.log?.('notice:speak', { id: n.id, try: n.tries })
      heard = await d.speak(n.text)
    } catch {
      heard = false
    } finally {
      speaking = false
      quietSince = null
    }
    if (!queue.includes(n)) return // told by another page meanwhile
    if (heard || n.tries >= MAX_TRIES) {
      drop(n.id)
      d.ack(n.id)
      d.log?.('notice:told', { id: n.id, heard, tries: n.tries })
    } else d.log?.('notice:cut', { id: n.id, try: n.tries })
  }

  return { add, drop, tick, pending: () => queue.map((x) => x.id), busy: () => speaking }
}
