/**
 * Limits of the helper agents (Codex on ChatGPT Plus, Gemini on a free Google sign-in): how a limit is recognised, and until when
 * the agent rests. A limit hold ends by itself at `until` (the hub then gives the agent one task again); a refused sign-in does
 * not end by itself — only the owner clears it. Nothing here retries: the hub decides, once per task and agent.
 */

export const LIMIT_RE = /usage limit|rate.?limit|too many requests|\b429\b|quota|resource.?exhausted|exhausted your capacity|try again (in|at|after)|limit (reached|exceeded)/i
export const AUTH_RE = /\b401\b|\b403\b|unauthori[sz]ed|not logged in|log ?in again|sign in again|token.*(expired|invalid|revoked)|refresh token|invalid_grant|login required|manual authorization is required/i

const MIN = 60_000
/** A limit whose end is not told: the first rest, doubled on each limit in a row, never longer than a day. */
export const DEFAULT_REST_MS = 60 * MIN
export const MAX_REST_MS = 24 * 60 * MIN

/** «in 2 hours 13 minutes», «after 5h12m30s», «in 45s», «retry in 30 seconds» → ms; null when not told. */
export function restFromText(text) {
  const s = String(text ?? '')
  const m = /(?:try again|reset|retry|available again|resets?)\D{0,20}?(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[\s,]*(?:and\s+)?)+)/i.exec(s)
  if (!m) return null
  let ms = 0
  for (const [, n, u] of m[1].matchAll(/(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi)) {
    const k = u.toLowerCase()
    ms += Number(n) * (k.startsWith('d') ? 1440 * MIN : k.startsWith('h') ? 60 * MIN : k.startsWith('s') ? 1000 : MIN)
  }
  return ms > 0 ? Math.min(ms, MAX_REST_MS) : null
}

/** «try again at 3:45 PM» (the machine's clock) → ms from now; null when not told. */
export function restFromClock(text, now = Date.now()) {
  const m = /try again at\s+(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(String(text ?? ''))
  if (!m) return null
  let h = Number(m[1]) % 12
  if (m[3]?.toLowerCase() === 'pm') h += 12
  else if (!m[3]) h = Number(m[1])
  const at = new Date(now)
  at.setHours(h, Number(m[2]), 0, 0)
  if (at.getTime() <= now) at.setDate(at.getDate() + 1)
  return Math.min(at.getTime() - now, MAX_REST_MS)
}

/**
 * The hold for a limit: until when the agent rests. `prev` is the hold it had (a limit again right after a rest doubles the
 * untold rest), `text` what the agent said.
 */
export function limitHold(reason, text, prev = null, now = Date.now()) {
  const told = restFromText(text) ?? restFromClock(text, now)
  const strikes = prev?.kind === 'limit' ? (prev.strikes ?? 1) + 1 : 1
  const rest = told ?? Math.min(DEFAULT_REST_MS * 2 ** (strikes - 1), MAX_REST_MS)
  // a minute more than told: the agent's own clock and ours are not the same
  const until = new Date(now + rest + (told ? MIN : 0)).toISOString()
  return { kind: 'limit', reason, at: new Date(now).toISOString(), until, strikes, told: Boolean(told) }
}

/** Is the hold over? Only a limit (and a local service that did not answer) ends by itself. */
export const holdOver = (hold, now = Date.now()) => ['limit', 'down'].includes(hold?.kind) && Boolean(hold.until) && Date.parse(hold.until) <= now
