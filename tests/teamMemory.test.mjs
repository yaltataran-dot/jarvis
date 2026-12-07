import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contextPack, isProcedure, packText, parseExperience, queryOf } from '../team/teamMemory.mjs'

test('experience block: only the last fenced block counts, bad JSON is no block, and it is never run', () => {
  const a = 'text\n```experience\n{"result":"first"}\n```\nmore\n```experience\n{"result":"second","proposals":[]}\n```\n'
  assert.equal(parseExperience(a).result, 'second')
  assert.equal(parseExperience('```experience\n{oops\n```'), null)
  assert.equal(parseExperience('```experience\n[1,2]\n```'), null)
  assert.equal(parseExperience('no block'), null)
})

test('a skill needs steps and a check: a description of work done is not one', () => {
  assert.equal(isProcedure({ question: 'Перезапуск моста', steps: ['systemctl restart jarvis-bridge', 'curl /health'], checks: ['ok:true'] }), true)
  assert.equal(isProcedure({ question: 'Сделал задачу', steps: ['сделал'], checks: ['проверил'] }), false)
  assert.equal(isProcedure({ question: 'Без проверки', steps: ['a', 'b'] }), false)
  assert.equal(isProcedure({ steps: ['a', 'b'], checks: ['c'] }), false)
})

test('the search query drops code and paths; the pack says plainly when the memory is unreachable', async () => {
  assert.equal(queryOf('Fix the rate limiter\n```js\nconst x = 1\n```\nin bridge/memoryHttp.mjs please'), 'Fix the rate limiter in please')
  process.env.JARVIS_MEMORY_HUB_TOKEN = '/nonexistent/token'
  const { contextPack: cp } = await import('../team/teamMemory.mjs?nofile')
  const { pack, items } = await cp({ taskRef: 't-1', project: 'tech', task: 'Проверить мост' })
  assert.deepEqual(items, [])
  assert.match(pack.status, /^unavailable/)
  const text = packText(pack)
  assert.match(text, /could not be reached/)
  assert.match(text, /```experience```/)
  assert.ok(typeof contextPack === 'function')
})

test('usedRefs: the experience block, or a plain «used:» list from a model that skips the block (qwen)', async () => {
  const { usedRefs } = await import('../team/teamMemory.mjs')
  assert.deepEqual(usedRefs('report\n```experience\n{"used":["lesson#3","nonsense","skill#2"]}\n```'), ['lesson#3', 'skill#2'])
  assert.deepEqual(usedRefs('1. проверка\n\nused:\n- lesson#12\n- lesson#10\n'), ['lesson#12', 'lesson#10'])
  assert.deepEqual(usedRefs('I used nothing special'), [])
})
