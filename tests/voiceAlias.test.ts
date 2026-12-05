import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ALIAS_DEADLINE_MS, BREAK_AFTER, BREAK_MS, CONTRACT, createAliasClient } from '../src/lib/voiceAlias.ts'
import { INTENT_PARAMS, PROJECTS, RESERVED_WORDS, describe, fromRecord, isTeachable, parseCommand, toRecord } from '../src/lib/intents.ts'

const contract = JSON.parse(readFileSync(new URL('./voice-alias.contract.json', import.meta.url), 'utf8'))
const YUG = { intent: 'open-project', project: 'yug-transfer' } as const
const BASE = 'https://jarvis.example.invalid/bridge'

type Call = { url: string; body: Record<string, unknown> }
/** A bridge that answers with `reply` (or fails), and the requests it was sent. */
function bridge(reply: (route: string, body: Record<string, unknown>) => unknown | Error | { __http: number }) {
  const calls: Call[] = []
  const fetcher = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    calls.push({ url, body })
    assert.equal(init.method, 'POST')
    assert.ok(init.signal, 'every request has a deadline')
    const r = reply(url.slice(url.lastIndexOf('/') + 1), body)
    if (r instanceof Error) throw r
    if (r && typeof r === 'object' && '__http' in r) return new Response('', { status: (r as { __http: number }).__http })
    return new Response(JSON.stringify(r), { status: 200 })
  }) as unknown as typeof fetch
  return { fetcher, calls }
}
let clock = 0
const client = (b: ReturnType<typeof bridge>, extra: Record<string, unknown> = {}) => {
  clock = 1_000
  return createAliasClient({ base: BASE, fetcher: b.fetcher, now: () => clock, ...extra })
}
const hit = { v: 1, ok: true, hit: true, id: 4, intent: 'open-project', params: { project: 'yug-transfer' } }

// ---------------------------------------------------------------- the contract, as the page keeps it

test('the page and the contract file agree: version, intents and their parameters, paths', () => {
  assert.equal(CONTRACT, contract.contract)
  assert.deepEqual(JSON.parse(JSON.stringify(INTENT_PARAMS)), contract.intents)
  assert.deepEqual(Object.keys(PROJECTS), contract.intents['open-project'].project)
  const b = bridge(() => ({ v: 1, ok: false, reason: 'x' }))
  const c = client(b)
  return Promise.all([c.lookup('a b'), c.propose('a b', 'c d', YUG), c.confirm(1, 't')]).then(() => {
    assert.deepEqual(b.calls.map((x) => x.url.replace(BASE, '')).sort(), Object.values(contract.paths).sort())
  })
})

test('what the page sends has the contract\'s shape: version first, only the fields the bridge allows', async () => {
  const b = bridge((route) => (route === 'propose' ? { v: 1, ok: true, id: 1, token: 'a'.repeat(32), status: 'candidate' } : { v: 1, ok: true, hit: false }))
  const c = client(b)
  await c.lookup(contract.requests.lookup.text)
  await c.propose(contract.requests.propose.heard, contract.requests.propose.corrected, YUG)
  await c.confirm(1, 'a'.repeat(32))
  const sent = Object.fromEntries(b.calls.map((x) => [x.url.slice(x.url.lastIndexOf('/') + 1), x.body]))
  assert.deepEqual(sent.lookup, contract.requests.lookup)
  assert.deepEqual(sent.propose, contract.requests.propose)
  assert.deepEqual(sent.confirm, { v: 1, id: 1, token: 'a'.repeat(32) })
})

test('a command is saved as its intent and parameters, and read back only through the catalogue', () => {
  assert.deepEqual(toRecord(YUG), { intent: 'open-project', params: { project: 'yug-transfer' } })
  assert.deepEqual(fromRecord('open-project', { project: 'yug-transfer' }), YUG)
  assert.equal(describe(YUG), 'открой проект Юг-Трансфер')
  // What the bridge could return and the page must not run:
  for (const [intent, params] of [
    ['turn-on-lights', {}],
    ['', {}],
    [undefined, { project: 'yug-transfer' }],
    [['open-project'], { project: 'yug-transfer' }],
    ['__proto__', {}],
    ['constructor', { project: 'yug-transfer' }],
    ['open-project', null],
    ['open-project', []],
    ['open-project', 'yug-transfer'],
    ['open-project', {}],
    ['open-project', { project: 'evil' }],
    ['open-project', { project: ['yug-transfer'] }],
    ['open-project', { project: 'yug-transfer', url: 'https://evil.example/' }],
    ['open-project', { Project: 'yug-transfer' }],
  ] as const) {
    assert.equal(fromRecord(intent, params), null, `${String(intent)} ${JSON.stringify(params)}`)
  }
})

test('a phrase is teachable when it is a phrase: two words, a few letters, and never a stop', () => {
  assert.equal(isTeachable('открой проект ю в трансфер'), true)
  for (const said of ['да', 'нет', 'стоп', 'стоп стоп', 'хватит', 'отмена', 'ага', 'трансфер', '', 'ю в']) assert.equal(isTeachable(said), false, said)
  for (const word of contract.reserved as string[]) assert.equal(isTeachable(`${word} ${word}`), false, word)
  assert.deepEqual([...RESERVED_WORDS].sort(), [...contract.reserved].sort(), 'the page and the bridge share one list')
})

// ---------------------------------------------------------------- lookup

test('a taught phrase comes back as a command of the catalogue', async () => {
  const b = bridge(() => hit)
  assert.deepEqual(await client(b).lookup('открой проект ю в трансфер'), { id: 4, command: YUG })
})

test('every answer that is not a clean hit is a miss: nothing thrown, nothing run', async () => {
  const bad: unknown[] = [
    { v: 1, ok: true, hit: false, reason: 'unknown' },
    { v: 1, ok: false, reason: 'disabled' },
    { v: 1, ok: false, reason: 'unsupported-version', supported: [1] },
    { v: 2, ok: true, hit: true, id: 4, intent: 'open-project', params: { project: 'yug-transfer' } },
    { ok: true, hit: true, id: 4, intent: 'open-project', params: { project: 'yug-transfer' } },
    { v: 1, ok: true, hit: true, id: 'four', intent: 'open-project', params: { project: 'yug-transfer' } },
    { v: 1, ok: true, hit: true, id: 4, intent: 'turn-on-lights', params: {} },
    { v: 1, ok: true, hit: true, id: 4, intent: 'open-project', params: { project: 'evil' } },
    { v: 1, ok: true, hit: true, id: 4, intent: 'open-project', params: { project: 'yug-transfer', exec: 'x' } },
    { v: 1, ok: true, hit: 'yes', id: 4, intent: 'open-project', params: { project: 'yug-transfer' } },
    null,
    'open-project',
    [],
    42,
  ]
  for (const reply of bad) {
    assert.equal(await client(bridge(() => reply)).lookup('открой проект ю в трансфер'), null, JSON.stringify(reply))
  }
})

test('a bridge that is down, slow, missing the route or sending rubbish is a miss, not an error', async () => {
  const cases: [string, () => unknown][] = [
    ['unreachable', () => new TypeError('fetch failed')],
    ['timeout', () => new DOMException('timed out', 'TimeoutError')],
    ['aborted', () => new DOMException('aborted', 'AbortError')],
    ['404', () => ({ __http: 404 })],
    ['500', () => ({ __http: 500 })],
  ]
  for (const [name, reply] of cases) {
    const r = await client(bridge(reply as never)).lookup('открой проект ю в трансфер')
    assert.equal(r, null, name)
  }
  const notJson = { fetcher: (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch, calls: [] as Call[] }
  assert.equal(await client(notJson).lookup('открой проект ю в трансфер'), null)
  assert.ok(ALIAS_DEADLINE_MS <= 700, 'it sits in front of the model: a short deadline')
})

test('after a few failures in a row it stops asking for a while; after a feature that is off, at once; success clears the count', async () => {
  let up = false
  const b = bridge(() => (up ? hit : new TypeError('down')))
  const c = client(b)
  for (let i = 0; i < BREAK_AFTER; i++) await c.lookup('a b c')
  assert.equal(b.calls.length, BREAK_AFTER)
  await c.lookup('a b c')
  assert.equal(b.calls.length, BREAK_AFTER, 'quiet: no request was made')
  clock += BREAK_MS + 1
  up = true
  assert.notEqual(await c.lookup('a b c'), null, 'asked again after the pause')
  // Failures that are not in a row do not add up.
  up = false
  const d = bridge(() => (up ? hit : new TypeError('down')))
  const e = client(d)
  await e.lookup('a b c')
  await e.lookup('a b c')
  up = true
  await e.lookup('a b c')
  up = false
  await e.lookup('a b c')
  await e.lookup('a b c')
  assert.equal(d.calls.length, 5, 'never quiet')
  // The bridge says the feature is off: not asked again for the pause.
  const off = bridge(() => ({ v: 1, ok: false, reason: 'disabled' }))
  const f = client(off)
  await f.lookup('a b c')
  await f.lookup('a b c')
  await f.propose('a b c', 'd e f', YUG)
  assert.equal(off.calls.length, 1)
})

// ---------------------------------------------------------------- propose and confirm

test('a proposal returns the id and the token; a duplicate has nothing to confirm; a conflict says so', async () => {
  const token = 'f'.repeat(32)
  assert.deepEqual(await client(bridge(() => ({ v: 1, ok: true, id: 7, token, status: 'candidate' }))).propose('a b c', 'd e f', YUG), { id: 7, token, conflict: false, duplicate: false })
  assert.deepEqual(await client(bridge(() => ({ v: 1, ok: true, id: 7, token, status: 'candidate', conflict: true }))).propose('a b c', 'd e f', YUG), { id: 7, token, conflict: true, duplicate: false })
  assert.deepEqual(await client(bridge(() => ({ v: 1, ok: true, duplicate: true, id: 7, status: 'confirmed' }))).propose('a b c', 'd e f', YUG), { id: 7, token: '', conflict: false, duplicate: true })
  for (const reply of [
    { v: 1, ok: false, reason: 'secret' },
    { v: 1, ok: false, reason: 'too-many-pending' },
    { v: 1, ok: true, id: 'x', token },
    { v: 1, ok: true, id: 7 },
    { v: 1, ok: true, id: 7, token: '' },
    null,
  ]) {
    assert.equal(await client(bridge(() => reply)).propose('a b c', 'd e f', YUG), null, JSON.stringify(reply))
  }
})

test('a confirmation counts only when the bridge says it is confirmed', async () => {
  assert.equal(await client(bridge(() => ({ v: 1, ok: true, id: 7, status: 'confirmed' }))).confirm(7, 't'), true)
  for (const reply of [
    { v: 1, ok: false, reason: 'expired' },
    { v: 1, ok: false, reason: 'bad-token' },
    { v: 1, ok: false, reason: 'conflict' },
    { v: 1, ok: true, id: 7, status: 'candidate' },
    { v: 1, ok: true },
    new TypeError('down'),
  ]) {
    assert.equal(await client(bridge(() => reply as never)).confirm(7, 't'), false, JSON.stringify(reply))
  }
})

// ---------------------------------------------------------------- what is built in stays built in

test('nothing taught is needed for what the catalogue already understands, and nothing in the client can run text', () => {
  assert.deepEqual(parseCommand('Открой проект Юг-Трансфер'), YUG)
  const code = readFileSync(new URL('../src/lib/voiceAlias.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(code, /\beval\(|new Function|innerHTML|document\.|window\.|location\.|localStorage/)
  const teach = readFileSync(new URL('../src/lib/teach.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(teach, /\beval\(|new Function|fetch\(|document\.|window\.|location\./, 'the dialog says what to do; it does nothing')
})

test('a bridge that keeps no aliases is found out before anything is offered: the probe says so, and costs one request', async () => {
  const on = bridge(() => ({ v: 1, ok: true, hit: false, reason: 'unknown' }))
  assert.equal(await client(on).probe(), true)
  assert.equal(on.calls.length, 1)
  assert.equal(on.calls[0].body.v, 1)
  for (const reply of [{ v: 1, ok: false, reason: 'disabled' }, { __http: 404 }, new TypeError('down'), null, { ok: true }]) {
    assert.equal(await client(bridge(() => reply as never)).probe(), false, JSON.stringify(reply))
  }
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  assert.match(app, /if \(step\.kind === 'offer' && !\(await aliases\.current!\.probe\(\)\)\) \{\s+teach\.current!\.reset\(\)[\s\S]{0,140}return false/)
})
