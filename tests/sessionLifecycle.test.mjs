import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadSource, sourceBetween } from './serverSource.mjs'
import { opening, sessionBindings, stateAccessors, stateSource } from './sessionSource.mjs'
import { persistSessions } from '../bridge/vzPrivacy.mjs'

const start = sourceBetween('  let sessionInventory', '  // Pump a session')
const restart = sourceBetween('      restart() {', '      // At its limit')
const resume = sourceBetween('      const replace = (resume) => {', '      const wanted = msg.id')

function rig({ mayOpen = true, init = () => Promise.resolve(), persist = true } = {}) {
  const log = []
  const sessions = []
  const options = []
  const warnings = []
  const life = loadSource(
    stateSource + '\n' + opening + start + '\n' + resume +
      '\nlet carryPending, vzSession\nconst lifecycle = {' + restart + '}',
    `{ ${stateAccessors}, startSession, replace, restart: lifecycle.restart,
      get carryPending() { return carryPending }, get vzSession() { return vzSession } }`,
    sessionBindings({
      MODEL_LINK: { mayOpenSession: () => mayOpen },
      persistSessions: () => persistSessions({ JARVIS_VZ_BROWSER: persist ? '' : '1' }),
      TURN_WAIT_CAP_MS: 30_000,
      latReport: (kind) => log.push(`end ${kind}`),
      clearTools: () => log.push('clear tools'),
      console: { log: () => {}, warn: (line) => warnings.push(line) },
      pump: async (q, gen) => log.push(`pump ${q.id} gen=${gen}`),
      query: (req) => {
        options.push(req.options)
        const id = sessions.length + 1
        const session = { id, initializationResult: init, close: () => log.push(`close ${id}`) }
        sessions.push(session)
        log.push(`open ${id}${req.options.resume ? ` resume=${req.options.resume}` : ''}`)
        return session
      },
    }),
  )
  return { life, log, sessions, options, warnings }
}

test('session options isolate settings and permissions and enable partial messages', () => {
  const { life, options } = rig({ persist: false })
  life.startSession()
  const fresh = options[0]
  assert.deepEqual(Object.keys(fresh), ['mcpServers', 'disallowedTools', 'systemPrompt', 'cwd', 'settingSources', 'persistSession', 'model', 'effort', 'env', 'maxTurns', 'permissionMode', 'includePartialMessages', 'canUseTool'])
  assert.deepEqual(fresh.settingSources, [])
  assert.deepEqual(fresh.disallowedTools, ['Bash'])
  assert.equal(fresh.maxTurns, 24)
  assert.equal(fresh.permissionMode, 'default')
  assert.equal(fresh.includePartialMessages, true)
  assert.equal(fresh.persistSession, false)
  assert.equal(fresh.systemPrompt, 'test prompt')
  assert.equal(fresh.cwd, '/test-home')
  assert.equal(fresh.model, 'test model')
  assert.equal(fresh.effort, 'medium')
  assert.deepEqual(fresh.env, { PATH: '/test/bin', ENABLE_TOOL_SEARCH: 'false' })
  assert.equal(typeof fresh.canUseTool, 'function')
  assert.equal('resume' in fresh, false)
  life.startSession('abc')
  assert.equal(options[1].resume, 'abc')
})

test('startSession opens and pumps a new live generation', () => {
  const { life, sessions, log, options } = rig()
  life.startSession()
  assert.equal(life.sessionGen, 1)
  assert.equal(life.session, sessions[0])
  assert.equal(options[0].persistSession, true)
  assert.equal(life.carryPending, true)
  assert.equal(life.vzSession, false)
  assert.deepEqual(log, ['open 1', 'pump 1 gen=1'])
})

test('a stopped or held model never starts a session or rotates to another login', () => {
  const { life, log, sessions, options } = rig({ mayOpen: false })
  const inbox = life.chan
  life.startSession('conv')
  assert.equal(life.sessionGen, 1)
  assert.equal(life.session, null)
  assert.equal(life.account, 'claude')
  assert.equal(life.chan, inbox)
  assert.deepEqual([log, sessions, options], [[], [], []])
})

test('restart closes the old inbox and session before restarting, with asides retained only on resume', () => {
  for (const id of ['conv-1', null]) {
    const { life, log } = rig()
    life.startSession()
    life.sessionId = id
    life.sessionEffort = 'high'
    life.turnTools.push('Read')
    const { asideLedger, chan } = life
    life.restart()
    assert.equal(chan.closed, true)
    assert.notEqual(life.chan, chan)
    assert.equal(life.sessionEffort, 'medium')
    assert.deepEqual(life.turnTools, [])
    assert.equal(life.asideLedger === asideLedger, Boolean(id))
    assert.deepEqual(log, ['open 1', 'pump 1 gen=1', 'close 1', 'end stuck', 'clear tools', id ? 'open 2 resume=conv-1' : 'open 2', 'pump 2 gen=3'])
  }
})

test('resume replacement closes the old inbox and session, resets effort, and returns the generation', () => {
  const { life, log } = rig()
  life.startSession()
  const old = life.chan
  life.sessionEffort = 'high'
  assert.equal(life.replace('conv-2'), 3)
  assert.equal(life.sessionGen, 3)
  assert.equal(life.sessionId, 'conv-2')
  assert.equal(life.sessionEffort, 'medium')
  assert.equal(old.closed, true)
  assert.notEqual(life.chan, old)
  assert.equal(life.carryPending, false)
  assert.deepEqual(log.slice(2), ['close 1', 'open 2 resume=conv-2', 'pump 2 gen=3'])
})

test('warm-up failure is diagnosed once and never opens a backup login', async () => {
  const { life, log, warnings } = rig({ init: () => Promise.reject(new Error('not logged in')) })
  life.startSession()
  await new Promise(setImmediate)
  assert.deepEqual(log, ['open 1', 'pump 1 gen=1'])
  assert.deepEqual(warnings, ['[jarvis] agent session warm-up failed: not logged in'])
  assert.equal(life.account, 'claude')
})

test('failed warm-up on a resumed, closed or replaced connection cannot open another session', async () => {
  for (const [id, after] of [['conv', () => {}], [null, (life) => { life.closed = true }], [null, (life) => life.sessionGen++]]) {
    const { life, sessions, warnings } = rig({ init: () => Promise.reject(new Error('failed')) })
    life.startSession(id)
    after(life)
    const gen = life.sessionGen
    await new Promise(setImmediate)
    assert.equal(life.sessionGen, gen)
    assert.equal(sessions.length, 1)
    assert.deepEqual(warnings, ['[jarvis] agent session warm-up failed: failed'])
  }
})
