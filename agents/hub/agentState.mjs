/**
 * A helper's state from what it reports and what the hub knows (hold, a run in progress). Pure, for the tests.
 * An executor that reports no positive sign at all (not signed in, not available, not reachable) is not «ready»:
 * its state is unknown, so it is neither shown as connected nor given work (codex audit 07.12.2026).
 */
export function statusOf(a, st, { hold = null, busy = false } = {}) {
  if (hold) return hold.kind === 'limit' ? 'limited' : hold.kind === 'ineligible' ? 'unavailable' : hold.kind === 'down' ? 'down' : 'unauthorized'
  if (a.role === 'primary') return st.state === 'connected' ? 'ready' : st.reachable === false || st.error ? 'down' : st.state ?? 'unknown'
  if (st.loggedIn === false) return 'unauthorized'
  if (st.available === false || st.reachable === false || st.error) return 'down'
  if (busy) return 'busy' // a job is running on it: that is the fact, whatever the payload says now
  if (!(st.loggedIn === true || st.available === true || st.reachable === true)) return 'unknown'
  return 'ready'
}
