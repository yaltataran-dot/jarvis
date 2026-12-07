import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeFailure, noLoginFrame, rateLimitMessage } from '../bridge/failures.mjs'
import { createModelLink } from '../bridge/modelLink.mjs'
import { createUsageLimit } from '../bridge/usageLimit.mjs'
import { LIMIT_PAUSE_FALLBACK_MS, LIMIT_PAUSE_MAX_MS, createTurnOutcome } from '../bridge/turnResult.mjs'

const T = Date.UTC(2026, 9, 19, 12, 0)

/** The tests whose clock and console are already stood in for. */
const mocked = new WeakMap()

/** The decision as server.mjs builds it, on one service profile, with the log captured. */
async function rig(t) {
  if (!mocked.has(t)) {
    t.mock.timers.enable({ apis: ['Date'], now: T })
    const sink = { lines: [] }
    for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...a) => sink.lines.push(`${level}: ${a.filter((x) => x !== '').join(' ')}`))
    mocked.set(t, sink)
  }
  const sink = mocked.get(t)
  sink.lines.length = 0
  const lines = sink.lines
  const lang = 'ru'
  const limit = createUsageLimit()
  const modelLink = createModelLink({ configDir: '.', lang, runStatus: async () => ({ loggedIn: true }) })
  await modelLink.refresh()
  const noLogin = (clock) => noLoginFrame({ clock, lang })
  const outcomeOf = createTurnOutcome({ modelLink, limit, lang, noLogin })
  const turn = (over = {}) => ({ apiError: null, interrupted: false, seconds: () => '2.5', tools: [], ...over })
  return { limit, modelLink, lines, outcomeOf, turn }
}

test('a success is "done" with its text and cost, logged with the tools it called', async (t) => {
  const r = await rig(t)
  const out = r.outcomeOf({ subtype: 'success', is_error: false, result: 'Сорок два.', total_cost_usd: 0.01 }, r.turn({ tools: ['WebSearch', 'jarvis_pc__read'] }))
  assert.deepEqual(out, { kind: 'ok', frame: { type: 'done', text: 'Сорок два.', costUsd: 0.01 } })
  assert.deepEqual(r.lines, ['log: [jarvis] turn ok in 2.5 s · tools: WebSearch, jarvis_pc__read'])
  const bare = r.outcomeOf({ subtype: 'success', is_error: false }, r.turn())
  assert.deepEqual(bare.frame, { type: 'done', text: '', costUsd: null })
  assert.equal(r.lines.at(-1), 'log: [jarvis] turn ok in 2.5 s')
})

test('a turn the page stopped is "failed" with the plain sentence, logged as interrupted, not as a failure', async (t) => {
  const r = await rig(t)
  const out = r.outcomeOf({ subtype: 'error_during_execution', is_error: true }, r.turn({ interrupted: true }))
  assert.deepEqual(out, { kind: 'failed', frame: { type: 'error', message: 'Запрос прервался на полпути.' } })
  assert.deepEqual(r.lines, ['log: [jarvis] turn interrupted after 2.5 s'])
  // An API error on it as well: a real failure, not a stop.
  r.outcomeOf({ subtype: 'error_during_execution', is_error: true }, r.turn({ interrupted: true, apiError: 'server_error' }))
  assert.match(r.lines.at(-1), /^error: \[jarvis\] turn failed after 2\.5 s: error_during_execution/)
})

test('the limit with no time given: this login held a minute, the limit frame, and the model paused in the log', async (t) => {
  const r = await rig(t)
  const out = r.outcomeOf({ subtype: 'success', is_error: true, api_error_status: 429, result: 'API Error: 429' }, r.turn())
  assert.equal(out.kind, 'rate')
  assert.deepEqual(out.frame, { type: 'error', kind: 'rate', resetAt: null, message: rateLimitMessage(null) })
  assert.equal(r.limit.blocked(T + LIMIT_PAUSE_FALLBACK_MS - 1)?.until, T + LIMIT_PAUSE_FALLBACK_MS)
  assert.equal(r.limit.blocked(T + LIMIT_PAUSE_FALLBACK_MS), null)
  assert.deepEqual(r.lines, [`error: [jarvis] turn failed after 2.5 s: usage limit (429) · model paused until ${new Date(T + LIMIT_PAUSE_FALLBACK_MS).toLocaleTimeString()}`])
})

test('the limit with its time: held until then, never more than six hours, and the time in the frame', async (t) => {
  const r = await rig(t)
  const soon = r.outcomeOf({ subtype: 'success', is_error: true, api_error_status: 429, result: "You've hit your session limit · resets 2pm (UTC)" }, r.turn())
  assert.deepEqual(soon.frame, { type: 'error', kind: 'rate', resetAt: '14:00', message: rateLimitMessage('14:00') })
  assert.equal(r.limit.blocked(Date.UTC(2026, 9, 19, 13, 59))?.until, Date.UTC(2026, 9, 19, 14, 0))
  assert.equal(r.limit.blocked(Date.UTC(2026, 9, 19, 14, 0)), null)
  // A time far off is capped: the model is tried again after six hours at most.
  const q = await rig(t)
  q.outcomeOf({ subtype: 'success', is_error: true, result: 'API Error: 429 · resets 11am (UTC)' }, q.turn())
  assert.equal(q.limit.blocked(T + LIMIT_PAUSE_MAX_MS - 1)?.until, T + LIMIT_PAUSE_MAX_MS)
  assert.equal(q.limit.blocked(T + LIMIT_PAUSE_MAX_MS), null)
})

test('a later retry delay extends the one profile’s hold and keeps the ordinary limit frame', async (t) => {
  const r = await rig(t)
  const msg = { subtype: 'success', is_error: true, api_error_status: 429 }
  r.outcomeOf(msg, r.turn())
  const out = r.outcomeOf(msg, r.turn({ waited: 120_000 }))
  assert.deepEqual(out.frame, noLoginFrame({ clock: null }))
  assert.equal(r.limit.blocked()?.until, T + 120_000)
  assert.deepEqual(r.modelLink.savedLimit(), { until: T + 120_000, clock: null })
})

test('another limit result cannot shorten an active hold', async (t) => {
  const r = await rig(t)
  const msg = { subtype: 'success', is_error: true, api_error_status: 429 }
  r.outcomeOf({ ...msg, result: 'resets 1pm (UTC)' }, r.turn())
  const out = r.outcomeOf(msg, r.turn())
  const until = Date.UTC(2026, 9, 19, 13, 0)
  assert.equal(out.kind, 'rate')
  assert.deepEqual(out.frame, noLoginFrame({ clock: '13:00' }))
  assert.deepEqual(r.modelLink.savedLimit(), { until, clock: '13:00' })
  assert.equal(r.limit.blocked()?.until, until)
})

test('a refused login blocks new sessions on the service profile', async (t) => {
  const r = await rig(t)
  const out = r.outcomeOf({ subtype: 'success', is_error: true, api_error_status: 401, result: 'API Error: 401' }, r.turn())
  assert.equal(out.kind, 'failed')
  assert.equal(out.frame.kind, 'unavailable')
  assert.match(out.frame.message, /401/)
  assert.equal(r.modelLink.blockedReason().code, 'unauthorized')
  assert.equal(r.modelLink.mayOpenSession(), false)
})

test('any other failure: a known outside cause is kind "service" with its sentence; otherwise the subtype\'s own, no kind', async (t) => {
  const r = await rig(t)
  const vpn = { subtype: 'success', is_error: true, result: 'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}' }
  const out = r.outcomeOf(vpn, r.turn({ tools: ['WebSearch'] }))
  assert.deepEqual(out, { kind: 'failed', frame: { type: 'error', kind: 'service', message: describeFailure(vpn, null, 'ru') } })
  assert.match(r.lines.at(-1), /^error: \[jarvis\] turn failed after 2\.5 s: success · is_error=true · api_status=none · api_error=none · tools: WebSearch · result: api-error 403/)
  const maxTurns = r.outcomeOf({ subtype: 'error_max_turns', is_error: true }, r.turn())
  assert.deepEqual(maxTurns.frame, { type: 'error', kind: 'service', message: 'Запрос шёл слишком долго и был остановлен.' })
  const budget = r.outcomeOf({ subtype: 'error_max_budget_usd', is_error: true }, r.turn())
  assert.deepEqual(budget, { kind: 'failed', frame: { type: 'error', message: 'Бюджет на этот запрос исчерпан.' } })
  const odd = r.outcomeOf({ subtype: 'error_something_new', is_error: true }, r.turn())
  assert.deepEqual(odd.frame, { type: 'error', message: 'Запрос завершился без ответа.' })
})

test('the turn\'s time is read when the line is written', async (t) => {
  const r = await rig(t)
  let calls = 0
  r.outcomeOf({ subtype: 'success', is_error: false, result: 'x' }, r.turn({ seconds: () => `${++calls}.0` }))
  assert.equal(calls, 1)
  assert.equal(r.lines.at(-1), 'log: [jarvis] turn ok in 1.0 s')
})

test('login refusals stop the profile while service failures leave it available', async (t) => {
  const cases = [
    [{ api_error_status: 401 }, null, 'unauthorized'],
    [{}, 'authentication_failed', 'unauthorized'],
    [{}, 'oauth_org_not_allowed', 'restricted'],
    [{ api_error_status: 500 }, null, null],
    [{ result: 'API Error: 529 {"type":"overloaded_error"}' }, null, null],
    [{}, 'overloaded', null],
    [{ subtype: 'error_during_execution' }, 'server_error', null],
    [{ result: 'fetch failed: getaddrinfo ENOTFOUND api.anthropic.com' }, null, null],
    [{}, 'billing_error', null],
  ]
  for (const [result, apiError, stop] of cases) {
    const r = await rig(t)
    const out = r.outcomeOf({ subtype: 'success', is_error: true, ...result }, r.turn({ apiError }))
    assert.equal(out.kind, 'failed')
    assert.equal(out.frame.kind, stop ? 'unavailable' : 'service')
    assert.equal(r.modelLink.blockedReason()?.code ?? null, stop)
    assert.equal(r.modelLink.mayOpenSession(), !stop)
  }
})

test('a refusal, a service failure and a usage limit have distinct model states', async (t) => {
  const cases = [
    [401, 'unauthorized', 'refused', 'unavailable'],
    [403, 'restricted', 'refused', 'unavailable'],
    [503, 'last-failed', 'unknown', 'service'],
    [429, 'limited', 'limited', 'rate'],
  ]
  for (const [status, state, access, kind] of cases) {
    const r = await rig(t)
    const out = r.outcomeOf({ subtype: 'success', is_error: true, api_error_status: status }, r.turn())
    assert.equal(out.frame.kind, kind)
    assert.equal(r.modelLink.status().state, state)
    assert.equal(r.modelLink.status().access, access)
    assert.equal(r.modelLink.mayOpenSession(), status === 503)
  }
})

test('a 429 holds the service profile for the retry delay, capped at six hours', async (t) => {
  const r = await rig(t)
  const out = r.outcomeOf({ subtype: 'success', is_error: true, api_error_status: 429 }, r.turn({ waited: 2 * LIMIT_PAUSE_MAX_MS }))
  assert.deepEqual(out.frame, noLoginFrame({ clock: null }))
  assert.equal(r.limit.blocked()?.until, T + LIMIT_PAUSE_MAX_MS)
  assert.equal(r.modelLink.mayOpenSession(), false)
  t.mock.timers.setTime(T + LIMIT_PAUSE_MAX_MS)
  assert.equal(r.limit.blocked(), null)
  assert.equal(r.modelLink.mayOpenSession(), true)
})
