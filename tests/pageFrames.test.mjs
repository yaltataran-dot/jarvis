import { loadSource, sourceBetween } from './serverSource.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInbox } from '../bridge/inbox.mjs'
import { asidesFrom } from '../bridge/turnText.mjs'
import { createResumable, transcriptPath } from '../bridge/resumable.mjs'
const handler = sourceBetween("  socket.on('message', (raw)", '  // The code says who ended it')
const latency = sourceBetween('  const latNew =', '  const ms =')

/**
 * The active connection's message handler with a stand-in turn queue and SDK session.
 */

const A = '0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d'
const B = '1b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d'

/** A socket with its frame handler; `init` is how the next replaced session starts. */
function rig({ dryAsk = false, init = () => Promise.resolve(), mayOpen = true } = {}) {
  const dir = mkdtempSync(join(process.cwd(), 'jarvis-frames-'))
  const sent = []
  const asked = []
  const replies = []
  const replaced = []
  let interrupts = 0
  const resumable = createResumable()
  const owner = { close() {} }
  let onFrame
  const s = loadSource(`
    let sessionGen = 0, closed = false, asked = false, sessionId = null, session = null
    let chan = createInbox(), sessionEffort = EFFORT
    const startSession = (resume) => {
      replaced.push(resume)
      sessionGen++
      session = { initializationResult: init }
    }
    ${latency}
    ${handler}
  `, `{
    get asked() { return asked }, set asked(value) { asked = value },
    set sessionId(value) { sessionId = value }, set closed(value) { closed = value },
    get sessionGen() { return sessionGen }, set sessionGen(value) { sessionGen = value },
  }`, {
    socket: { on: (event, fn) => { assert.equal(event, 'message'); onFrame = fn } },
    createInbox, asidesFrom, transcriptPath, existsSync, homedir, init, replaced, owner,
    TRACE: false, DIALOG_LOG: false, TURN_LOG: null, recordTrace: () => {},
    GPT_PRIMARY: false, DRY_ASK: dryAsk, DRY_REPLY: 'Готово.', EFFORT: 'medium', MEMORY: null,
    ASK_GUARD: { check: () => 'go' }, factClient: 'test',
    AGENT_NOTICES: null, AGENTS_HUB: null, ownerReview: null, ownerVoice: false, planVoice: { wants: () => false }, // 5.8: the handler now consults plan voice first
    RESUMABLE: resumable, account: 'claude', PROFILE: { dir: join(dir, 'claude') },
    MODEL_LINK: { mayOpenSession: () => mayOpen },
    send: (f) => sent.push(f), reply: (f) => replies.push(f),
    turns: { ask: (id, item) => asked.push([id, item]), interrupt: () => interrupts++ },
  })
  const frame = (f) => onFrame(Buffer.from(typeof f === 'string' ? f : JSON.stringify(f)))
  const transcript = (id, account = 'claude') => {
    const p = transcriptPath(join(dir, account), homedir(), id)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, '')
  }
  return { s, sent, asked, replies, replaced, interrupts: () => interrupts, resumable, owner, frame, transcript, done: () => rmSync(dir, { recursive: true, force: true }) }
}

const settle = () => new Promise((r) => setImmediate(r))

test('what is not JSON, or no frame the bridge knows, is dropped without a word', () => {
  const r = rig()
  r.frame('{not json')
  r.frame({ type: 'nonsense' })
  r.frame({ type: 'ask', text: 42 })
  r.frame({ type: 'reply', id: 7 })
  assert.deepEqual([r.sent, r.asked, r.replies, r.replaced, r.interrupts(), r.s.asked], [[], [], [], [], 0, false])
  r.done()
})

test('a ping is answered with a pong, and a trace frame with nothing', () => {
  const r = rig()
  r.frame({ type: 'ping' })
  r.frame({ type: 'trace', step: 'x', info: {} })
  assert.deepEqual(r.sent, [{ type: 'pong' }])
  r.done()
})

test('a question goes to the turn queue with its asides read and a latency record, and marks the socket as asking', () => {
  const r = rig()
  const aside = { id: 'a', said: 'Который час?', reply: 'Четыре.' }
  r.frame({ type: 'ask', id: 'q1', text: 'Привет', asides: [aside, { id: '', said: 'x', reply: 'y' }] })
  assert.equal(r.s.asked, true)
  assert.equal(r.asked.length, 1)
  const [id, item] = r.asked[0]
  assert.equal(id, 'q1')
  assert.equal(item.text, 'Привет')
  assert.deepEqual(item.asides, [aside], 'only well-formed asides')
  assert.equal(item.lat.id, 'q1')
  assert.ok(item.lat.recv > 0)
  r.frame({ type: 'ask', id: 5, text: 'Ещё' })
  assert.equal(r.asked[1][0], null, 'an id that is not a string is no id')
  assert.equal(r.asked[1][1].asides, null)
  assert.deepEqual(r.sent, [], 'the frames are the turn queue\'s to send')
  r.done()
})

test('each question keeps the session resumable for this socket', () => {
  const r = rig()
  r.frame({ type: 'ask', id: 'q1', text: 'Привет' })
  assert.equal(r.resumable.check(A, 'claude').ok, false, 'no session id yet')
  r.s.sessionId = A
  r.frame({ type: 'ask', id: 'q2', text: 'Ещё' })
  assert.deepEqual(r.resumable.check(A, 'claude'), { ok: true, holder: r.owner })
  r.done()
})

test('DRY mode answers after a second and a half with the same frames as a turn, and never asks the model', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const r = rig({ dryAsk: true })
  r.frame({ type: 'ask', id: 'd1', text: 'Привет' })
  t.mock.timers.tick(1499)
  assert.deepEqual(r.sent, [])
  t.mock.timers.tick(1)
  assert.deepEqual(r.sent, [{ type: 'text', delta: 'Готово.', ask: 'd1' }, { type: 'done', text: 'Готово.', costUsd: 0, ask: 'd1' }])
  assert.deepEqual([r.asked, r.s.asked], [[], false])
  r.done()
})

test('a reply goes to the bridge\'s own requests; an interrupt to the turn queue', () => {
  const r = rig()
  r.frame({ type: 'reply', id: 'cap1', ok: true })
  r.frame({ type: 'interrupt' })
  assert.deepEqual(r.replies, [{ type: 'reply', id: 'cap1', ok: true }])
  assert.equal(r.interrupts(), 1)
  r.done()
})

test('a resume is refused once a question is under way, for a session not handed out here or to another login, and without its transcript', () => {
  const r = rig()
  r.transcript(A)
  r.transcript(B, 'backup')
  r.resumable.issue(A, 'claude', r.owner)
  r.resumable.issue(B, 'backup', r.owner)
  const C = '2b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d'
  r.resumable.issue(C, 'claude', r.owner)
  r.frame({ type: 'resume', id: 'not-an-id' })
  r.frame({ type: 'resume', id: '3b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d' })
  r.frame({ type: 'resume', id: B })
  r.frame({ type: 'resume', id: C })
  r.s.asked = true
  r.frame({ type: 'resume', id: A })
  assert.deepEqual(r.sent, Array(5).fill({ type: 'resumed', ok: false }))
  assert.deepEqual([r.replaced, r.asked], [[], []])
  r.done()
})

test('a resume: the old holder ended, the session replaced on it and handed to this socket, "resumed" once it has started', async () => {
  const r = rig()
  r.transcript(A)
  let closed = 0
  const old = { close: () => closed++ }
  r.resumable.issue(A, 'claude', old)
  r.frame({ type: 'resume', id: A })
  assert.equal(closed, 1, 'two sockets never share a session')
  assert.deepEqual(r.replaced, [A])
  assert.deepEqual(r.resumable.check(A, 'claude'), { ok: true, holder: r.owner })
  assert.deepEqual(r.sent, [], 'not before the session has started')
  await settle()
  assert.deepEqual(r.sent, [{ type: 'resumed', ok: true }])
  assert.deepEqual(r.asked, [], 'nothing is replayed')
  r.done()
})

test('resume refuses a valid transcript while the model is stopped', () => {
  const r = rig({ mayOpen: false })
  try {
    r.transcript(A)
    r.resumable.issue(A, 'claude', { close: () => assert.fail('holder closed on refusal') })
    r.frame({ type: 'resume', id: A })
    assert.deepEqual(r.sent, [{ type: 'resumed', ok: false }])
    assert.deepEqual(r.replaced, [])
  } finally {
    r.done()
  }
})

test('this socket holding the session already is not ended by its own resume', async () => {
  const r = rig()
  r.transcript(A)
  let closed = 0
  r.owner.close = () => closed++
  r.resumable.issue(A, 'claude', r.owner)
  r.frame({ type: 'resume', id: A })
  await settle()
  assert.equal(closed, 0)
  r.done()
})

test('a resumed session that will not start: a fresh one in its place and the page told no — unless a question has gone into it', async () => {
  for (const askedMeanwhile of [false, true]) {
    let fail
    const r = rig({ init: () => new Promise((_, reject) => (fail = reject)) })
    r.transcript(A)
    r.resumable.issue(A, 'claude', r.owner)
    r.frame({ type: 'resume', id: A })
    if (askedMeanwhile) r.frame({ type: 'ask', id: 'q', text: 'Привет' })
    fail(new Error('no transcript loaded'))
    await settle()
    assert.deepEqual(r.replaced, askedMeanwhile ? [A] : [A, null])
    assert.deepEqual(r.sent, [{ type: 'resumed', ok: false }])
    r.done()
  }
})

test('a resume overtaken by another session, or by the socket closing, says nothing', async () => {
  for (const overtake of [(r) => r.s.sessionGen++, (r) => (r.s.closed = true)]) {
    for (const init of [() => Promise.resolve(), () => Promise.reject(new Error('x'))]) {
      const r = rig({ init })
      r.transcript(A)
      r.resumable.issue(A, 'claude', r.owner)
      r.frame({ type: 'resume', id: A })
      overtake(r)
      await settle()
      assert.deepEqual(r.sent, [])
      assert.deepEqual(r.replaced, [A], 'and does not replace the session again')
      r.done()
    }
  }
})
