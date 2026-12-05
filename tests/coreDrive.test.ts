import { test } from 'node:test'
import assert from 'node:assert/strict'
import { coreTarget, followCore, idleDrive, nextQuality, type CoreDrive } from '../src/lib/coreDrive.ts'

/** Run the shown drive for `ms` at 60 frames a second. */
const run = (from: CoreDrive, phase: string, ms: number) => {
  for (let t = 0; t < ms; t += 1000 / 60) followCore(from, coreTarget(phase), 1 / 60)
  return from
}

test('each state is told apart: listening draws in, thinking turns and pulses, speaking carries out', () => {
  const idle = coreTarget('dormant')
  const listen = coreTarget('listening')
  const think = coreTarget('thinking')
  const speak = coreTarget('speaking')
  assert.equal(idle.pulse, 0, 'at rest no pulse runs round the ring')
  assert.ok(idle.segments > 0 && idle.comets > 0 && idle.motes > 0, 'at rest it never stops altogether')
  assert.ok(listen.flow < 0 && listen.listen === 1 && listen.glow > idle.glow)
  assert.ok(think.flow === 0 && think.pulse > 0 && think.segments > listen.segments && think.comets > listen.comets)
  assert.ok(speak.flow > 0 && speak.speak === 1)
  assert.deepEqual(coreTarget('tooling').think, 1, 'reaching a service is still working')
  assert.deepEqual(coreTarget('nonsense'), idle)
})

test('no layer runs at the pace of another: the layers move together, never in step', () => {
  for (const phase of ['dormant', 'listening', 'thinking', 'speaking']) {
    const t = coreTarget(phase)
    const rates = [t.segments, t.comets, t.motes]
    assert.equal(new Set(rates).size, rates.length, phase)
  }
})

test('a change of state is eased: no jump in a frame, there within a second and a half', () => {
  const d = run(idleDrive(), 'dormant', 500)
  const before = { ...d }
  followCore(d, coreTarget('thinking'), 1 / 60)
  assert.ok(Math.abs(d.segments - before.segments) < 0.1, 'one frame moves it a little')
  run(d, 'thinking', 1500)
  assert.ok(Math.abs(d.think - 1) < 0.01 && Math.abs(d.segments - coreTarget('thinking').segments) < 0.02)
})

test('«Стоп» and the end of an answer: back to rest, none of the speaking left', () => {
  const d = run(idleDrive(), 'speaking', 2000)
  assert.ok(d.speak > 0.99)
  run(d, 'dormant', 2000)
  assert.ok(d.speak < 0.01 && d.pulse < 0.01 && Math.abs(d.glow - 1) < 0.01)
})

test('a long frame (a tab coming back) lands on the target, it does not overshoot', () => {
  const d = followCore(idleDrive(), coreTarget('thinking'), 5)
  assert.deepEqual(d, coreTarget('thinking'))
  const neg = followCore(idleDrive(), coreTarget('thinking'), -1)
  assert.deepEqual(neg, idleDrive(), 'a clock going backwards changes nothing')
})

test('quality steps down on slow frames, back up only after a while, and never below its floor', () => {
  let q = 1
  for (let i = 0; i < 120; i++) q = nextQuality(q, 40, 1 / 30)
  assert.equal(q, 0.35)
  const low = q
  for (let i = 0; i < 60; i++) q = nextQuality(q, 16, 1 / 60)
  assert.ok(q > low && q < 0.5, 'one good second is not enough to go back to full')
  for (let i = 0; i < 60 * 10; i++) q = nextQuality(q, 16, 1 / 60)
  assert.equal(q, 1)
  assert.equal(nextQuality(0.7, 22, 1 / 60), 0.7, 'between the two thresholds it holds')
})
