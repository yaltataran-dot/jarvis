import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../src/lib/bridge.ts', import.meta.url), 'utf8').replace(/\r/g, '')
test('saving a fact reads «Запоминаю» on the screen, not the name of a tool', () => {
  assert.match(src, /raw === 'mcp__jarvis_memory__remember_fact'\) return LANG === 'ru' \? 'Запоминаю'/)
})
