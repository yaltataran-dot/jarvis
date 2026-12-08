import { test } from 'node:test'
import assert from 'node:assert/strict'
import { statusOf } from '../agentState.mjs'

const executor = { role: 'executor' }
test('an executor with no positive sign is unknown, not ready (codex audit 07.12.2026)', () => {
  assert.equal(statusOf(executor, {}), 'unknown')
  assert.equal(statusOf(executor, { localConcurrency: 1 }), 'unknown')
  assert.equal(statusOf(executor, {}, { busy: true }), 'busy', 'a running job stays visible (codex re-audit)')
})
test('real payloads keep their state', () => {
  assert.equal(statusOf(executor, { loggedIn: true, auth: 'chatgpt-plus' }), 'ready')
  assert.equal(statusOf(executor, { available: true, localConcurrency: 1 }), 'ready')
  assert.equal(statusOf(executor, { available: true }, { busy: true }), 'busy')
  assert.equal(statusOf(executor, { loggedIn: false }), 'unauthorized')
  assert.equal(statusOf(executor, { available: false }), 'down')
  assert.equal(statusOf(executor, { available: true }, { hold: { kind: 'limit' } }), 'limited')
  assert.equal(statusOf({ role: 'primary' }, { state: 'connected' }), 'ready')
})
