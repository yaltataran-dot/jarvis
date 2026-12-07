import { test } from 'node:test'
import assert from 'node:assert/strict'
import { memoryPackOf, memoryRefsOf } from '../jobMemory.mjs'

test('only well-formed memory refs are kept, at most ten', () => {
  assert.deepEqual(memoryRefsOf(['skill#2', 'bad#x', 'lesson#12', 7, 'knowledge#1;DROP']), ['skill#2', 'lesson#12'])
  assert.equal(memoryRefsOf(Array.from({ length: 20 }, (_, i) => `skill#${i}`)).length, 10)
  assert.deepEqual(memoryRefsOf('skill#2'), [])
})
test('the pack is text, without control characters, within the task limit', () => {
  assert.equal(memoryPackOf('a\u0007b\nc'), 'a b\nc')
  assert.equal(memoryPackOf('x'.repeat(5000)).length, 2000)
  assert.equal(memoryPackOf({ text: 'x' }), '')
})
