import test from 'node:test'
import assert from 'node:assert/strict'
import { AUTH_RE, LIMIT_RE, holdOver, limitHold, restFromClock, restFromText } from '../agents/limits.mjs'

const MIN = 60_000
test('a rest told in words or in h/m/s', () => {
  assert.equal(restFromText('You have hit your usage limit. Try again in 2 hours 13 minutes.'), (2 * 60 + 13) * MIN)
  assert.equal(restFromText('Quota exceeded. Your quota will reset after 5h12m30s.'), (5 * 3600 + 12 * 60 + 30) * 1000)
  assert.equal(restFromText('429 Too Many Requests, retry in 45s'), 45_000)
  assert.equal(restFromText('usage limit reached'), null)
  assert.equal(restFromText('try again in 9 days'), 24 * 60 * MIN)
})
test('a rest told by the clock', () => {
  const now = new Date('2026-12-06T10:00:00').getTime()
  assert.equal(restFromClock('Try again at 3:45 PM.', now), (5 * 60 + 45) * MIN)
  assert.equal(restFromClock('Try again at 9:00 AM.', now), 23 * 60 * MIN)
})
test('limits and sign-in failures are told apart', () => {
  for (const t of ['RESOURCE_EXHAUSTED', 'You have exhausted your capacity on this model', 'Quota exceeded for quota metric', 'status 429', "You've hit your usage limit"]) assert.ok(LIMIT_RE.test(t), t)
  for (const t of ['invalid_grant', '401 Unauthorized', 'Manual authorization is required but the current session is non-interactive']) assert.ok(AUTH_RE.test(t), t)
  assert.ok(!LIMIT_RE.test('TypeError: x is not a function'))
})
test('an untold rest doubles on limits in a row, at most a day, and ends by itself', () => {
  const now = Date.parse('2026-12-06T10:00:00Z')
  const a = limitHold('limit', 'usage limit', null, now)
  assert.equal(Date.parse(a.until) - now, 60 * MIN)
  const b = limitHold('limit', 'usage limit', a, now)
  assert.equal(Date.parse(b.until) - now, 120 * MIN)
  let h = b
  for (let i = 0; i < 10; i++) h = limitHold('limit', 'usage limit', h, now)
  assert.equal(Date.parse(h.until) - now, 24 * 60 * MIN)
  const told = limitHold('limit', 'try again in 10 minutes', h, now)
  assert.equal(Date.parse(told.until) - now, 11 * MIN)
  assert.ok(!holdOver(told, now))
  assert.ok(holdOver(told, now + 11 * MIN))
  assert.ok(!holdOver({ kind: 'unauthorized', reason: 'x', at: '' }, now + 1e12))
})
