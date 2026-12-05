import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_TRIES, QUIET_MS, createNotices } from '../src/lib/notices.ts'

/** Background results told by voice: only in a quiet moment, never twice, cut ones said again. */

function rig({ heard = () => true } = {}) {
  let t = 0
  let quiet = true
  const said: string[] = []
  const acked: string[] = []
  const n = createNotices({
    quiet: () => quiet,
    speak: async (text) => {
      said.push(text)
      return heard()
    },
    ack: (id) => acked.push(id),
    now: () => t,
  })
  const wait = async (ms: number) => {
    for (let i = 0; i < ms / 500; i++) {
      t += 500
      await n.tick()
    }
  }
  return { n, said, acked, wait, setQuiet: (q: boolean) => (quiet = q) }
}

test('said after a pause of quiet, then told to the bridge; nothing before the pause', async () => {
  const r = rig()
  r.n.add({ id: 'j-1', text: 'Codex завершил работу.' })
  await r.n.tick()
  assert.deepEqual(r.said, [], 'not at once: the pause first')
  await r.wait(QUIET_MS + 500)
  assert.deepEqual(r.said, ['Codex завершил работу.'])
  assert.deepEqual(r.acked, ['j-1'])
  await r.wait(5000)
  assert.equal(r.said.length, 1, 'once')
})

test('never over the user: while he is not standing by nothing is said; the pause starts again after', async () => {
  const r = rig()
  r.n.add({ id: 'j-1', text: 'a' })
  r.setQuiet(false)
  await r.wait(10_000)
  assert.deepEqual(r.said, [])
  r.setQuiet(true)
  await r.wait(1000)
  r.setQuiet(false) // the user spoke again before the pause was long enough
  await r.wait(500)
  r.setQuiet(true)
  await r.wait(1000)
  assert.deepEqual(r.said, [], 'the pause is counted afresh')
  await r.wait(1000)
  assert.deepEqual(r.said, ['a'])
})

test('the same notice twice is one; one told by another page is dropped; oldest first', async () => {
  const r = rig()
  r.n.add({ id: 'j-1', text: 'первое' })
  r.n.add({ id: 'j-1', text: 'первое' })
  r.n.add({ id: 'j-2', text: 'второе' })
  r.n.add({ id: 'j-3', text: 'третье' })
  r.n.drop('j-2')
  await r.wait(10_000)
  assert.deepEqual(r.said, ['первое', 'третье'])
  assert.deepEqual(r.acked, ['j-1', 'j-3'])
  r.n.add({ id: 'j-1', text: 'первое' }) // a resend after a reconnect
  r.n.add({ id: 'j-2', text: 'второе' })
  await r.wait(10_000)
  assert.deepEqual(r.said, ['первое', 'третье'], 'what was told or dropped is not said again')
})

test('cut by the user: said again at the next quiet moment, at most MAX_TRIES times, then given up as told', async () => {
  const r = rig({ heard: () => false })
  r.n.add({ id: 'j-1', text: 'a' })
  await r.wait(20_000)
  assert.equal(r.said.length, MAX_TRIES)
  assert.deepEqual(r.acked, ['j-1'])
  let k = 0
  const r2 = rig({ heard: () => ++k > 1 })
  r2.n.add({ id: 'j-2', text: 'b' })
  await r2.wait(20_000)
  assert.equal(r2.said.length, 2, 'cut once, heard the second time')
  assert.deepEqual(r2.acked, ['j-2'])
})

test('a notice told by another page while this one speaks it is not acknowledged twice', async () => {
  let release: (v: boolean) => void = () => {}
  let t = 0
  const acked: string[] = []
  const n = createNotices({ quiet: () => true, speak: () => new Promise<boolean>((r) => (release = r)), ack: (id) => acked.push(id), now: () => t })
  n.add({ id: 'j-1', text: 'a' })
  for (let i = 0; i < 5; i++) {
    t += 500
    void n.tick()
  }
  await new Promise((r) => setImmediate(r))
  assert.equal(n.busy(), true)
  n.drop('j-1')
  release(true)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(acked, [])
})
