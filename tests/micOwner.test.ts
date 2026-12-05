import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMicOwner, lockName, ownerOf, type Channel, type Locks } from '../src/lib/micOwner.ts'

/**
 * One browser as the instances see it: one lock manager and one channel name,
 * shared by every tab. A tab that crashes loses its locks without a word on
 * the channel, which is the case the poll is for.
 */
function browser() {
  const held = new Map<string, { tab: string; release: () => void }>()
  const listeners = new Map<string, (e: { data: unknown }) => void>()
  const intervals = new Set<() => void>()
  let clock = 1000

  const tab = (name: string) => {
    const locks: Locks = {
      request: (lock, cb) =>
        new Promise((resolve) => {
          let release = () => {}
          const done = cb().then(() => {
            held.delete(lock)
            resolve(undefined)
          })
          release = () => void done
          held.set(lock, { tab: name, release })
        }),
      query: async () => ({ held: [...held.keys()].map((n) => ({ name: n })) }),
    }
    const channel: Channel = {
      postMessage: (data) => {
        for (const [who, l] of listeners) if (who !== name) l({ data })
      },
      addEventListener: (_t, l) => void listeners.set(name, l),
      close: () => void listeners.delete(name),
    }
    const changes: boolean[] = []
    const owner = createMicOwner({
      id: name,
      locks,
      channel,
      onChange: (owns) => changes.push(owns),
      now: () => clock,
      timers: {
        setInterval: (fn) => {
          intervals.add(fn)
          return fn
        },
        clearInterval: (fn) => void intervals.delete(fn as () => void),
      },
    })
    return { owner, changes }
  }

  return {
    tab,
    tick: (ms = 10) => {
      clock += ms
    },
    /** A tab gone without a goodbye: its locks are released by the browser. */
    crash: (name: string) => {
      for (const [lock, h] of [...held]) if (h.tab === name) held.delete(lock)
      listeners.delete(name)
    },
    poll: async () => {
      for (const fn of intervals) fn()
      await settle()
    },
  }
}

const settle = () => new Promise((r) => setTimeout(r, 0))

test('the owner is the latest activation, ties broken by id; other locks are ignored', () => {
  assert.equal(ownerOf([]), null)
  assert.equal(ownerOf([lockName(5, 'a'), lockName(9, 'b'), lockName(7, 'c')]), 'b')
  assert.equal(ownerOf([lockName(9, 'a'), lockName(9, 'b')]), 'b')
  assert.equal(ownerOf(['something-else', undefined, lockName(3, 'x:y')]), 'x:y')
})

test('the tab activated last has the microphone; the one before loses it at once', async () => {
  const b = browser()
  const one = b.tab('one')
  const two = b.tab('two')
  await one.owner.claim()
  assert.equal(one.owner.owns(), true)
  assert.equal(await two.owner.elsewhere(), true, 'a new tab sees the microphone is taken')

  b.tick()
  await two.owner.claim()
  await settle()
  assert.equal(two.owner.owns(), true)
  assert.equal(one.owner.owns(), false)
  assert.deepEqual(one.changes, [true, false])

  b.tick()
  await one.owner.claim()
  await settle()
  assert.equal(one.owner.owns(), true)
  assert.equal(two.owner.owns(), false)
  assert.deepEqual(two.changes, [true, false])
})

test('closing the owner gives the microphone back to the tab activated before it', async () => {
  const b = browser()
  const one = b.tab('one')
  const two = b.tab('two')
  await one.owner.claim()
  b.tick()
  await two.owner.claim()
  await settle()
  two.owner.close()
  await settle()
  await settle()
  assert.equal(one.owner.owns(), true)
  assert.deepEqual(one.changes, [true, false, true])
})

test('an owner that dies without a word is noticed by the poll', async () => {
  const b = browser()
  const one = b.tab('one')
  const two = b.tab('two')
  await one.owner.claim()
  b.tick()
  await two.owner.claim()
  await settle()
  b.crash('two')
  assert.equal(one.owner.owns(), false, 'nothing said yet')
  await b.poll()
  assert.equal(one.owner.owns(), true)
})

test('a tab never activated never takes the microphone, even when it is free', async () => {
  const b = browser()
  const one = b.tab('one')
  const idle = b.tab('idle')
  await one.owner.claim()
  one.owner.close()
  await b.poll()
  assert.equal(idle.owner.owns(), false)
  assert.equal(await idle.owner.elsewhere(), false, 'and nobody else has it either')
  assert.deepEqual(idle.changes, [])
})

test('two claims in one millisecond still order, the second one winning', async () => {
  const b = browser()
  const one = b.tab('one')
  await one.owner.claim()
  await one.owner.claim()
  assert.equal(one.owner.owns(), true)
  assert.deepEqual(one.changes, [true], 'claiming again while owning changes nothing')
})

test('without Web Locks: the only instance once activated, losing it to a claim elsewhere', async () => {
  const listeners: Array<(e: { data: unknown }) => void> = []
  const channel = (): Channel => {
    let mine: ((e: { data: unknown }) => void) | null = null
    return {
      postMessage: (data) => {
        for (const l of listeners) if (l !== mine) l({ data })
      },
      addEventListener: (_t, l) => {
        mine = l
        listeners.push(l)
      },
      close: () => {},
    }
  }
  const changes: boolean[] = []
  const a = createMicOwner({ id: 'a', locks: null, channel: channel(), onChange: (o) => changes.push(o) })
  const b = createMicOwner({ id: 'b', locks: null, channel: channel(), onChange: () => {} })
  await a.claim()
  assert.equal(a.owns(), true)
  assert.equal(await a.elsewhere(), false)
  b.close()
  assert.equal(a.owns(), true, 'a goodbye is not a claim')
  const c = createMicOwner({ id: 'c', locks: null, channel: channel(), onChange: () => {} })
  await c.claim()
  assert.equal(a.owns(), false)
  assert.deepEqual(changes, [true, false])
})
