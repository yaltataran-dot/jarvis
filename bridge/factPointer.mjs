/**
 * Which records the last spoken answer was made from, per client, so that «забудь этот факт» points at what THIS
 * device just heard. It was one variable for the whole bridge: with a phone and a computer open, a «забудь» on one
 * retired the fact last read on the other.
 *
 * Only this pointer is per client. The facts themselves stay in the one knowledge base, so a fact forgotten on one
 * device is gone on all of them. Keyed by the client, not by the socket: the answer can arrive over plain HTTP
 * (/knowledge/answer) and a dropped socket must not lose it. A request with no client id (jarvis.example.invalid, which has one
 * page in practice) shares LEGACY_CLIENT and behaves as before.
 *
 * Held in memory only. Kept free of imports so the tests can run it.
 */
export const LEGACY_CLIENT = 'legacy'
export const POINTER_TTL_MS = 30 * 60 * 1000
export const POINTER_MAX = 64
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/

/** The client named by the gateway's X-Jarvis-Client. Anything else is the shared legacy client. */
export function clientFromHeaders(headers) {
  const id = headers?.['x-jarvis-client']
  return typeof id === 'string' && CLIENT_ID.test(id) && id !== LEGACY_CLIENT ? id : LEGACY_CLIENT
}

export function createFactPointers({ ttlMs = POINTER_TTL_MS, max = POINTER_MAX, now = () => Date.now() } = {}) {
  const pointers = new Map()
  return {
    /** A copy, so that a caller's list cannot change what is kept. */
    set(client, ids) {
      pointers.delete(client)
      pointers.set(client, { ids: [...ids], expires: now() + ttlMs })
      // Oldest first: a Map iterates in insertion order, and set() re-inserts.
      while (pointers.size > max) pointers.delete(pointers.keys().next().value)
    },
    get(client) {
      const p = pointers.get(client)
      if (!p) return []
      if (p.expires <= now()) {
        pointers.delete(client)
        return []
      }
      return [...p.ids]
    },
    size: () => pointers.size,
  }
}
