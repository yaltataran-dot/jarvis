/**
 * The shared memory's HTTP door (stage 2, approved by the owner 06.12.2026): POST /memory/{search,submit,review,candidates}.
 *
 * Who is calling is decided here, from a token, never from what the body says:
 *   - only a direct loopback connection — a request that came through Caddy (X-Forwarded-*) or from a page (Origin)
 *     is refused; Caddy also strips Authorization on its way to the bridge, so a token cannot travel from outside;
 *   - `Authorization: Bearer <token>`; the bridge keeps only SHA-256 hashes of tokens, in a root-only file
 *     (JARVIS_MEMORY_TOKENS, default ./config/memory-tokens.json: { "<sha256 hex>": "claude", ... });
 *   - a token can never name the owner: the owner's memory is reached only through the JARVIS dialog;
 *   - a gateway (the hub) names the agent it speaks for in `actFor`; memoryApi checks it may.
 * Rights, audit, secrets, self-confirm and duplicates are memoryApi.mjs's job; this file only authenticates and parses.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { DEFAULT_PRINCIPALS } from './memoryApi.mjs'

export const MEMORY_ROUTES = ['search', 'submit', 'review', 'candidates', 'use', 'proposerule']
/** Per principal: a runaway helper loop is cut off, the owner's dialog never goes through here. */
export const RATE = { perMinute: 120, perDay: 5000 }
/** Who may log the use of experience (memoryUsage.mjs): the lead and the gateway that hands out task context. */
const USE_PRINCIPALS = new Set(['claude', 'hub'])
const BODY_MAX = 16 * 1024
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

const hashOf = (token) => createHash('sha256').update(token).digest('hex')

/** Token hashes → principal ids, re-read when the file changes (so a token is revoked without a restart). */
export function tokenStore(file) {
  let cache = { mtimeMs: -1, map: new Map(), revoked: new Set() }
  /**
   * The same file may name agents cut off at once, whoever speaks for them: { "revoked": ["qwen"] } stops the hub
   * acting for qwen without touching the hub's token (owner TZ: immediate per-helper revocation).
   */
  const lookup = (token) => {
    if (typeof token !== 'string' || token.length < 32) return null
    let st
    try {
      st = statSync(file)
    } catch {
      return null
    }
    // A token file anyone else can read or write is not trusted at all.
    if ((st.mode & 0o077) !== 0 || st.uid !== (process.getuid?.() ?? st.uid)) return null
    if (st.mtimeMs !== cache.mtimeMs) {
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'))
        cache = { mtimeMs: st.mtimeMs, map: new Map(Object.entries(raw).filter(([h, id]) => /^[0-9a-f]{64}$/.test(h) && typeof id === 'string' && id !== 'owner')),
          revoked: new Set(Array.isArray(raw.revoked) ? raw.revoked.filter((id) => typeof id === 'string') : []) }
      } catch {
        return null
      }
    }
    const want = Buffer.from(hashOf(token), 'hex')
    for (const [h, id] of cache.map) if (timingSafeEqual(Buffer.from(h, 'hex'), want)) return cache.revoked.has(id) ? null : id
    return null
  }
  // Read after a token lookup in the same request, which refreshed the file.
  lookup.revoked = (id) => cache.revoked.has(id)
  return lookup
}

/**
 * Returns `handle(req, res)` → true when the request was a /memory/* one (answered), false to let the caller go on.
 * `api` is createMemoryApi(...) or null (memory off / schema not migrated → 503).
 */
export function createMemoryHttp({ api, proposeRule = api?.proposeRule, usage = null, tokens, log = () => {}, rate = RATE, now = () => Date.now() }) {
  const windows = new Map()
  const timing = { calls: 0, totalMs: 0, maxMs: 0 }
  /** A sliding minute and a calendar day per principal; true when the call is within both. */
  const within = (principal) => {
    const t = now()
    const day = new Date(t).toISOString().slice(0, 10)
    let w = windows.get(principal)
    if (!w || w.day !== day) w = { day, today: 0, recent: [] }
    w.recent = w.recent.filter((x) => t - x < 60_000)
    windows.set(principal, w)
    if (w.recent.length >= rate.perMinute || w.today >= rate.perDay) return false
    w.recent.push(t)
    w.today++
    return true
  }
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }
  /** { taskRef, target, id, event } or { taskRef, outcome: 'succeeded'|'failed' } — ids and codes only. */
  const use = (principal, actFor, input) => {
    if (!USE_PRINCIPALS.has(principal)) return { ok: false, status: 403, code: 'no-use' }
    // Attribution follows the same delegation as the memory API (codex audit): a gateway only for an agent it may
    // speak for, anyone else only as itself — never 'owner'.
    let by = principal
    if (actFor !== undefined) {
      const agent = DEFAULT_PRINCIPALS.find((p) => p.id === actFor && p.role === 'agent')
      const gateway = DEFAULT_PRINCIPALS.find((p) => p.id === principal)
      if (!agent || !gateway?.actFor?.includes(agent.id)) return { ok: false, status: 403, code: 'bad-actfor' }
      by = agent.id
    }
    if (!usage) return { ok: false, status: 503, code: 'memory-off' }
    try {
      // No wholesale «the task went well» crediting everything offered: outcomes go record by record (codex audit).
      if (input.outcome !== undefined) return { ok: false, status: 400, code: 'per-record-only' }
      // A success or failure only for a record that was actually given to that task, and only one of the two.
      if (input.event === 'succeeded' || input.event === 'failed') {
        const had = usage.eventsFor?.(input.taskRef, input.target, input.id) ?? []
        if (!had.includes('offered')) return { ok: false, status: 409, code: 'not-offered' }
        if (had.includes(input.event === 'succeeded' ? 'failed' : 'succeeded')) return { ok: false, status: 409, code: 'outcome-set' }
      }
      return { ok: true, outcome: 'ok', recorded: usage.record({ taskRef: input.taskRef, principal: by, target: input.target, id: input.id, event: input.event }) ? 1 : 0 }
    } catch {
      return { ok: false, status: 400, code: 'bad-usage' }
    }
  }
  async function handle(req, res) {
    const m = /^\/memory\/([a-z]+)$/.exec((req.url ?? '').split('?')[0])
    if (!m) return false
    const route = m[1]
    const forwarded = Object.keys(req.headers).some((h) => h.startsWith('x-forwarded') || h === 'forwarded' || h === 'x-real-ip')
    if (!LOOPBACK.has(req.socket?.remoteAddress) || forwarded || req.headers.origin) {
      log(`[memory-api] refused ${route}: not a local direct call`)
      send(res, 403, { ok: false, code: 'local-only' })
      return true
    }
    if (req.method !== 'POST' || !MEMORY_ROUTES.includes(route)) {
      send(res, 404, { ok: false, code: 'not-found' })
      return true
    }
    const auth = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')
    const principal = auth ? tokens(auth[1]) : null
    if (!principal) {
      log(`[memory-api] refused ${route}: no valid token`)
      send(res, 401, { ok: false, code: 'no-token' })
      return true
    }
    if (!within(principal)) {
      log(`[memory-api] refused ${route}: rate limit for ${principal}`)
      send(res, 429, { ok: false, code: 'rate-limit' })
      return true
    }
    if (route === 'proposerule' ? !proposeRule : !api) {
      send(res, 503, { ok: false, code: 'memory-off' })
      return true
    }
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > BODY_MAX) {
        send(res, 413, { ok: false, code: 'too-large' })
        req.destroy()
        return true
      }
    }
    let body
    try {
      body = JSON.parse(raw || '{}')
    } catch {
      send(res, 400, { ok: false, code: 'bad-json' })
      return true
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      send(res, 400, { ok: false, code: 'bad-json' })
      return true
    }
    // A gateway names the agent; anyone else is just itself. Nothing else in the body says who is calling.
    const { actFor, ...input } = body
    // What the caller wrote goes to the log only when it has the shape of an agent name.
    const actName = actFor === undefined ? '' : /^[a-z0-9_-]{1,32}$/i.test(String(actFor)) ? String(actFor) : '(invalid)'
    if (typeof actFor === 'string' && tokens.revoked?.(actFor)) {
      log(`[memory-api] refused ${route}: ${principal}→${actName} revoked`)
      send(res, 403, { ok: false, code: 'revoked' })
      return true
    }
    const who = actFor === undefined ? principal : { id: principal, actFor }
    const started = process.hrtime.bigint()
    const result = route === 'use' ? use(principal, actFor, input) :
      route === 'proposerule' ? proposeRule(who, input) : api[route](who, input)
    const ms = Number(process.hrtime.bigint() - started) / 1e6
    timing.calls++
    timing.totalMs += ms
    timing.maxMs = Math.max(timing.maxMs, ms)
    log(`[memory-api] ${principal}${actName ? `→${actName}` : ''} ${route} ${result.ok ? result.outcome : result.code}`)
    send(res, result.ok ? (result.status ?? 200) : result.status, result)
    return true
  }
  handle.timing = () => ({ calls: timing.calls, avgMs: timing.calls ? +(timing.totalMs / timing.calls).toFixed(2) : 0, maxMs: +timing.maxMs.toFixed(2) })
  return handle
}
