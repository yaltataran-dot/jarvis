import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadSource } from './serverSource.mjs'
import { stateAccessors, stateBindings, stateSource } from './sessionSource.mjs'

const createSocketState = ({ effort }) => loadSource(stateSource, `{ ${stateAccessors} }`, { ...stateBindings, EFFORT: effort })

/**
 * Initial state from the active connection handler.
 */

test('a new connection starts as the handler\'s lets did', () => {
  const s = createSocketState({ effort: 'medium', account: 'claude' })
  const { chan, asideLedger, ...plain } = s
  assert.deepEqual(plain, {
    closed: false,
    sessionEffort: 'medium',
    turnMayShow: false,
    lat: null,
    turnStartedAt: 0,
    turnTools: [],
    turnApiError: null,
    turnDelivery: null,
    session: null,
    sessionGen: 0,
    sessionId: null,
    asked: false,
    account: 'claude',
  })
  assert.equal(chan.closed, false)
  assert.equal(chan.next(), undefined, 'an empty inbox')
  assert.deepEqual(asideLedger.fresh([{ id: 'a', said: 's', reply: 'r' }]).map((x) => x.id), ['a'], 'a ledger that has handed nothing over')
})

test('two connections share nothing: their own inbox, ledger and lists', () => {
  const a = createSocketState({ effort: 'low', account: 'claude' })
  const b = createSocketState({ effort: 'low', account: 'claude' })
  assert.notEqual(a.chan, b.chan)
  assert.notEqual(a.asideLedger, b.asideLedger)
  assert.notEqual(a.turnTools, b.turnTools)
  a.turnTools.push('WebSearch')
  a.chan.put({ text: 'x' })
  a.asked = true
  assert.deepEqual(b.turnTools, [])
  assert.equal(b.chan.next(), undefined)
  assert.equal(b.asked, false)
})

test('state is initialized inside the connection handler before opening a session', () => {
  const server = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8').replace(/\r/g, '')
  const at = server.indexOf("wss.on('connection', (socket, req) => {")
  const open = server.indexOf('  const openSession =', at)
  assert.ok(at >= 0 && open > at)
  for (const declaration of stateSource.split('\n')) {
    assert.ok(server.slice(at, open).includes(declaration))
    assert.ok(!server.slice(0, at).includes(declaration))
  }
})
