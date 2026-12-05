import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8').replace(/\r/g, '')
test('the limit line ends the processing state before it is said', () => {
  assert.match(app, /setPhase\('speaking'\)\n\s*spk\.say\(limitLine\(/)
})
