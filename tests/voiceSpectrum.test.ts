import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BANDS,
  fold,
  publishOutput,
  pumpSpectrum,
  readOutput,
  settle,
  spectrum,
  TOP_BIN_256,
  TOP_BIN_512,
} from '../src/lib/voiceSpectrum.ts'

test('fold: silence is all zero, a loud frame is clamped to one, never NaN', () => {
  const out = new Float32Array(BANDS)
  fold(new Uint8Array(256), out)
  assert.ok(out.every((v) => v === 0))
  fold(new Uint8Array(256).fill(255), out)
  assert.ok(out.every((v) => v === 1))
  fold(new Uint8Array(0), out)
  assert.ok(out.every((v) => v === 0), 'an empty frame is silence')
})

test('fold: a quiet room is nothing, and a voice keeps its shape instead of pinning every band at one', () => {
  const out = new Float32Array(BANDS)
  // About -80 dB everywhere: room noise.
  fold(new Uint8Array(256).fill(70), out)
  assert.ok(out.every((v) => v === 0))
  // A voice: loud low bins (-45 dB), falling off to the room's -80 dB at the top.
  const voice = new Uint8Array(256)
  for (let i = 0; i < 96; i++) voice[i] = Math.round(200 - (i / 96) * 127)
  fold(voice, out)
  assert.ok(out[0] > 0.7 && out[0] < 1, 'the loudest band is high but not pinned')
  assert.ok(out[BANDS - 1] < 0.2, 'the top falls away')
  assert.ok(out[0] - out[BANDS / 2] > 0.2, 'the slope survives')
})

test('fold: energy low in the voice lands in the first bands, energy high up in the last', () => {
  const out = new Float32Array(BANDS)
  const low = new Uint8Array(256)
  for (let i = 2; i < 8; i++) low[i] = 200
  fold(low, out, TOP_BIN_512)
  assert.ok(out[0] > 0.5 && out[BANDS - 1] === 0)
  const high = new Uint8Array(128)
  for (let i = 40; i < 48; i++) high[i] = 200
  fold(high, out, TOP_BIN_256)
  assert.ok(out[BANDS - 1] > 0.5 && out[0] === 0)
})

test('settle: rises with the voice faster than it falls, and stays within 0..1', () => {
  const shown = new Float32Array(BANDS)
  const loud = new Float32Array(BANDS).fill(1)
  settle(shown, loud, 1 / 60)
  const up = shown[0]
  settle(shown, loud, 2)
  assert.equal(shown[0], 1)
  settle(shown, new Float32Array(BANDS), 1 / 60)
  assert.ok(1 - shown[0] < up, 'one frame of silence takes less off than one frame of voice put on')
  assert.ok(shown[0] > 0 && shown[0] <= 1)
})

test('only a real analyser feeds the wave; without one it falls flat and says so', () => {
  const withdraw = publishOutput((out) => out.fill(0.8))
  const into = new Float32Array(BANDS)
  assert.equal(readOutput(into), true)
  for (let i = 0; i < 60; i++) pumpSpectrum(readOutput, 1 / 60)
  assert.equal(spectrum.live, true)
  assert.ok(spectrum.bands[0] > 0.79)

  withdraw()
  assert.equal(readOutput(into), false)
  for (let i = 0; i < 60; i++) pumpSpectrum(readOutput, 1 / 60)
  assert.equal(spectrum.live, false)
  assert.ok(spectrum.bands.every((v) => v < 0.01), 'no voice, no wave — nothing made up in its place')
})

test('the end of one sentence does not cut off the next one that already took over', () => {
  const first = publishOutput((out) => out.fill(0.2))
  const second = publishOutput((out) => out.fill(0.6))
  first()
  const into = new Float32Array(BANDS)
  assert.equal(readOutput(into), true)
  assert.ok(Math.abs(into[0] - 0.6) < 1e-6)
  second()
  assert.equal(readOutput(into), false)
})
