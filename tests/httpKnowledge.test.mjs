import { assertHttpGuards, loadHttp, request } from './serverSource.mjs'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { openKnowledge } from '../bridge/knowledge.mjs'
import { answerRequest } from '../bridge/knowledgeRoute.mjs'
import { createFactPointers, clientFromHeaders } from '../bridge/factPointer.mjs'
import { projectFor } from '../bridge/recall.mjs'
import { answerQuery } from '../bridge/memoryQuery.mjs'

const KNOWLEDGE_ANSWER_PATH = '/knowledge/answer'
const MAX_BODY = 4096

/**
 * The active /knowledge/answer handler against an in-memory SQLite database.
 */

let kb
const deferred = []
const logs = []
let withKb = true
const FACT_POINTERS = createFactPointers()
const deps = {
  get KNOWLEDGE() { return { kb: withKb ? kb : null } },
  projectFor, answerRequest, answerQuery, FACT_POINTERS, clientFromHeaders,
  memoryDeps: () => ({ kb: withKb ? kb : null, mem: null, facts: null }),
  console: { log: (line) => logs.push(line), warn: (line) => logs.push(line) },
  setImmediate: (fn) => deferred.push(fn),
}

before(() => {
  kb = openKnowledge({ dir: ':memory:' })
  kb.add({ question: 'Какой у меня любимый кофе', answer: 'Капучино без сахара', provenance: 'user-explicit' })
})
after(() => kb.close())

async function post(body) {
  const res = await request(loadHttp(deps), { method: 'POST', url: KNOWLEDGE_ANSWER_PATH, body })
  return new Response(res.body, { status: res.status, headers: res.headers })
}

test('a question the user has answered before: 200, the answer and its id, no-store, the CORS headers; the use is counted after', async () => {
  deferred.length = 0
  const r = await post(JSON.stringify({ text: 'какой у меня любимый кофе?' }))
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('content-type'), 'application/json')
  assert.equal(r.headers.get('cache-control'), 'no-store')
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://page.example')
  assert.equal(r.headers.get('vary'), 'origin')
  const j = await r.json()
  assert.equal(j.hit, true)
  assert.equal(j.answer, 'Капучино без сахара')
  assert.equal(typeof j.id, 'number', 'the record id, as the knowledge base keeps it')
  assert.equal(typeof j.ms, 'number')
  assert.equal(deferred.length, 1, 'counting the use waits until the answer is sent')
  assert.deepEqual(FACT_POINTERS.get(clientFromHeaders({})), [j.id])
  deferred[0]()
})

test('a question it does not know: still 200, hit false with the reason', async () => {
  const r = await post(JSON.stringify({ text: 'Как зовут мою собаку' }))
  assert.equal(r.status, 200)
  const j = await r.json()
  assert.equal(j.hit, false)
  assert.equal(typeof j.reason, 'string')
  assert.equal(typeof j.ms, 'number')
})

test('an empty body is an empty question: a miss, not an error', async () => {
  const r = await post('')
  assert.equal(r.status, 200)
  assert.equal((await r.json()).hit, false)
})

test('a bridge without a knowledge base always misses, with 200', async () => {
  withKb = false
  try {
    const r = await post(JSON.stringify({ text: 'какой у меня любимый кофе?' }))
    assert.equal(r.status, 200)
    assert.equal((await r.json()).hit, false)
  } finally {
    withKb = true
  }
})

test('a body that is not JSON: 400 "bad json", with the CORS headers', async () => {
  const r = await post('{not json')
  assert.equal(r.status, 400)
  assert.equal(await r.text(), 'bad json')
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://page.example')
})

test(`a body over ${MAX_BODY} characters destroys the request and attempts a 413`, async () => {
  assert.equal(MAX_BODY, 4096)
  const res = await request(loadHttp(deps), {
    method: 'POST', url: KNOWLEDGE_ANSWER_PATH, body: JSON.stringify({ text: 'x'.repeat(MAX_BODY + 100) }),
  })
  assert.equal(res.status, 413)
  assert.equal(res.body.toString(), 'body too large')
  assert.equal(res.requestDestroyed, true)
})

test('logs carry hit or miss and timings, never the words asked', () => {
  assert.ok(logs.some((l) => /knowledge_hit id=\d+.*\dms/.test(l)))
  assert.ok(logs.some((l) => /knowledge_miss reason=\S+.*\dms/.test(l)))
  assert.ok(logs.every((l) => !/кофе|собак/i.test(l)))
})

test('wiring: /knowledge/answer uses the active knowledge and memory paths behind access checks', async () => {
  assertHttpGuards("if (req.method === 'POST' && req.url === '/knowledge/answer')")
  const r = await request(loadHttp(deps, { trusted: false }), { method: 'POST', url: KNOWLEDGE_ANSWER_PATH })
  assert.equal(r.status, 403)
  for (const headers of [{ host: 'evil.example' }, { origin: 'https://evil.example' }]) {
    const denied = await request(loadHttp(deps), { method: 'POST', url: KNOWLEDGE_ANSWER_PATH, headers })
    assert.equal(denied.status, 403)
    assert.equal(denied.headers['access-control-allow-origin'], undefined)
  }
})
