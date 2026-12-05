import { fromRecord, toRecord, type Command } from './intents'

/**
 * The page's side of the voice aliases — what the user has taught JARVIS a
 * heard phrase means (bridge/voiceAlias.mjs in the memory line; the contract
 * is tests/voice-alias.contract.json, kept as one file in both repositories).
 *
 * Three questions to the bridge: is this phrase one I was taught
 * (`lookup`), here is a correction to save (`propose`), and the user said «да»
 * to that question (`confirm`). Each one answers with `ok` and, for a lookup,
 * `hit`; anything else is a miss.
 *
 * This sits in front of the model, so it can never be the reason a phrase is
 * slow, fails or runs something it should not:
 *  - a short deadline, and every failure — no bridge, no such route, a feature
 *    that is off, a version it does not speak, a reply of the wrong shape — is a
 *    miss, and the phrase goes on the way it always did; nothing throws;
 *  - after a few failures in a row it stops asking for a while, so a bridge
 *    without the feature costs one failed round trip, not one per phrase;
 *  - what comes back is not trusted: it is turned into a command only through
 *    the page's own catalogue (`fromRecord`), which knows its intents and their
 *    parameters. An intent it does not know, parameters it does not allow, an
 *    id of the wrong type — ignored.
 *
 * No imports from the browser's environment, so it is tested as it is.
 */

export const CONTRACT = 1
export const ALIAS_DEADLINE_MS = 500
/** Failures in a row, then this long without asking. */
export const BREAK_AFTER = 3
export const BREAK_MS = 5 * 60_000

export type AliasTrace = (step: string, info: Record<string, string | number | boolean>) => void

/** A phrase no one has taught: the question that asks only whether the bridge keeps aliases at all. */
export const PROBE_TEXT = 'проверка связи с памятью'

export type AliasClient = {
  /** Whether the bridge keeps voice aliases (and is reachable): asked before offering to remember anything, so a bridge without them is not offered. */
  probe: () => Promise<boolean>
  /** The command a heard phrase has been taught to mean, or null. */
  lookup: (said: string) => Promise<{ id: number; command: Command } | null>
  /** Offer a correction for saving: a candidate on the bridge, and the token its confirmation needs. */
  propose: (heard: string, corrected: string, command: Command) => Promise<{ id: number; token: string; conflict: boolean; duplicate: boolean } | null>
  /** The user's «да» to that offer. */
  confirm: (id: number, token: string) => Promise<boolean>
}

type Reply = { ok?: unknown; hit?: unknown; id?: unknown; intent?: unknown; params?: unknown; token?: unknown; conflict?: unknown; duplicate?: unknown; status?: unknown; reason?: unknown }

export function createAliasClient(o: {
  /** The bridge's address over http(s), as the other routes use it. */
  base: string
  fetcher?: typeof fetch
  trace?: AliasTrace
  deadlineMs?: number
  now?: () => number
}): AliasClient {
  const { base, fetcher = fetch, trace = () => {}, deadlineMs = ALIAS_DEADLINE_MS, now = () => Date.now() } = o
  let failures = 0
  let quietUntil = 0

  const fail = (route: string, why: string): null => {
    // A bridge that says it has no such feature will say it again: wait before asking.
    if (why === 'disabled' || why === 'unsupported-version' || why === 'http-404') failures = BREAK_AFTER
    else failures++
    if (failures >= BREAK_AFTER) quietUntil = now() + BREAK_MS
    trace(`alias:${route}`, { ok: false, why })
    return null
  }

  /** The reply to a request, or null for anything that is not a well-formed answer from the bridge. */
  const ask = async (route: 'lookup' | 'propose' | 'confirm', body: Record<string, unknown>): Promise<Reply | null> => {
    if (now() < quietUntil) {
      trace(`alias:${route}`, { ok: false, why: 'quiet' })
      return null
    }
    try {
      const res = await fetcher(`${base}/voice-alias/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ v: CONTRACT, ...body }),
        signal: AbortSignal.timeout(deadlineMs),
      })
      if (!res.ok) return fail(route, `http-${res.status}`)
      const r = (await res.json()) as Reply | null
      if (r === null || typeof r !== 'object' || (r as { v?: unknown }).v !== CONTRACT) return fail(route, 'shape')
      if (r.ok !== true) return fail(route, typeof r.reason === 'string' ? r.reason.slice(0, 30) : 'refused')
      failures = 0
      return r
    } catch (err) {
      return fail(route, err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'unreachable')
    }
  }

  return {
    async probe() {
      return (await ask('lookup', { text: PROBE_TEXT })) !== null
    },

    async lookup(said) {
      const r = await ask('lookup', { text: said })
      if (!r || r.hit !== true || !Number.isInteger(r.id)) return null
      const command = fromRecord(r.intent, r.params)
      if (!command) {
        // Not an error of the bridge: a newer one may know intents this page does not.
        trace('alias:lookup', { ok: true, hit: false, why: 'unknown-intent' })
        return null
      }
      trace('alias:lookup', { ok: true, hit: true })
      return { id: r.id as number, command }
    },

    async propose(heard, corrected, command) {
      const { intent, params } = toRecord(command)
      const r = await ask('propose', { heard, corrected, intent, params })
      if (!r || !Number.isInteger(r.id)) return null
      // Already taught the same: nothing to confirm, nothing to ask.
      if (r.duplicate === true) return { id: r.id as number, token: '', conflict: false, duplicate: true }
      if (typeof r.token !== 'string' || !r.token) return null
      trace('alias:propose', { ok: true, conflict: r.conflict === true })
      return { id: r.id as number, token: r.token, conflict: r.conflict === true, duplicate: false }
    },

    async confirm(id, token) {
      const r = await ask('confirm', { id, token })
      const done = r !== null && r.status === 'confirmed'
      trace('alias:confirm', { ok: done })
      return done
    },
  }
}
