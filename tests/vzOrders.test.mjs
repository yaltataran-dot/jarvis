import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createOrchClient } from '../bridge/instagramOrch.mjs'
import { vseZakazyServer } from '../bridge/vseZakazyOrch.mjs'
import { balanceServer, readBalances } from '../bridge/balance.mjs'
import { routePhrase } from '../src/lib/turnRoute.ts'
import { localAnswer } from '../src/lib/localAnswer.ts'

/**
 * Orders and balance, called as the model calls them: over MCP, tool server → real socket client → a stand-in for the
 * panel's socket. A stand-in answer is what the amount in the reply must come from; nothing here is a canned phrase.
 */

const META = { basis: 'дата поездки', updatedAt: '2026-10-28T09:00:00.000Z', stale: false, complete: true }
const ORD = (id, priceKind, priceRub) => ({ id, section: 'all', statusNorm: 'completed_by_driver', tripAt: '2026-10-01T10:00', tariff: 'Стандарт', priceKind, ...(priceRub === undefined ? {} : { priceRub }), fromCity: 'Химки' })
const ALL = [ORD('1', 'numeric', 1000), ORD('2', 'numeric', 2500), ORD('3', 'unknown'), ORD('4', 'numeric', 500)]

let dir, sock, srv, seen, mode
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vzord-'))
  sock = join(dir, 's.sock')
  srv = createServer((req, res) => {
    seen.push(req.url)
    const u = new URL(req.url, 'http://x')
    const send = (code, body) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(body)))
    if (mode === 'down') return send(500, { error: 'сбой' })
    if (mode === 'person') return send(200, { ...META, orders: [{ ...ALL[0], clientName: 'X' }], total: 1, truncated: false, filter: {} })
    if (u.pathname === '/vz/count') return send(200, { ...META, filter: {}, count: ALL.length, byStatus: { completed_by_driver: ALL.length } })
    if (u.pathname === '/vz/orders') {
      const limit = Number(u.searchParams.get('limit')), off = Number(u.searchParams.get('offset') ?? 0)
      const part = ALL.slice(off, off + limit)
      return send(200, { ...META, filter: { status: u.searchParams.get('status') }, total: ALL.length, returned: part.length, offset: off, truncated: off + part.length < ALL.length, orders: part })
    }
    const m = /^\/vz\/order\/(\d+)$/.exec(u.pathname)
    if (m) return ALL.find((o) => o.id === m[1]) ? send(200, { ...META, order: ALL.find((o) => o.id === m[1]) }) : send(404, { error: 'нет такого' })
    send(404, {})
  })
  await new Promise((ok) => srv.listen(sock, ok))
})
after(() => { srv.close(); rmSync(dir, { recursive: true, force: true }) })
beforeEach(() => { seen = []; mode = 'ok' })

async function connect(server) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.instance.connect(a)
  const c = new Client({ name: 't', version: '1' })
  await c.connect(b)
  return c
}
const text = (r) => r.content.map((x) => x.text).join('\n')

test('vz_sum reads the records from the panel and adds only numeric prices; unknown is counted apart', async () => {
  const c = await connect(vseZakazyServer(createOrchClient(sock)))
  const r = await c.callTool({ name: 'vz_sum', arguments: { status: 'completed_by_driver' } })
  assert.ok(seen.some((u) => u.startsWith('/vz/orders?')), 'went to the panel')
  assert.match(text(r), /4[\s ]000 ₽/)
  const json = JSON.parse(text(r).slice(text(r).indexOf('{')))
  assert.equal(json.sumRub, 4000)
  assert.equal(json.withNumericPrice, 3)
  assert.equal(json.withoutNumericPrice, 1)
  assert.equal(json.criteria.status, 'completed_by_driver')
  assert.match(json.note, /не оборот/)
})

test('vz_sum pages through a selection longer than one page', async () => {
  const c = await connect(vseZakazyServer(createOrchClient(sock)))
  const big = Array.from({ length: 120 }, (_, i) => ORD(String(i + 10), 'numeric', 10))
  const keep = ALL.splice(0, ALL.length, ...big)
  try {
    const r = await c.callTool({ name: 'vz_sum', arguments: {} })
    assert.equal(JSON.parse(text(r).slice(text(r).indexOf('{'))).sumRub, 1200)
    assert.equal(seen.filter((u) => u.startsWith('/vz/orders?')).length, 3)
  } finally { ALL.splice(0, ALL.length, ...keep) }
})

test('vz_order returns the cost of one order from the panel', async () => {
  const c = await connect(vseZakazyServer(createOrchClient(sock)))
  const r = await c.callTool({ name: 'vz_orders', arguments: { id: '2' } })
  assert.deepEqual(seen, ['/vz/order/2'])
  assert.match(text(r), /"priceRub": 2500/)
  const miss = await c.callTool({ name: 'vz_orders', arguments: { id: '99' } })
  assert.equal(miss.isError, true)
  assert.match(text(miss), /Цифр нет/)
})

test('vz_count asks the panel and returns its count', async () => {
  const c = await connect(vseZakazyServer(createOrchClient(sock)))
  const r = await c.callTool({ name: 'vz_count', arguments: {} })
  assert.match(text(r), /"count":4/)
})

test('a panel failure is reported as no figure, not as a number', async () => {
  mode = 'down'
  const c = await connect(vseZakazyServer(createOrchClient(sock)))
  for (const name of ['vz_sum', 'vz_count', 'vz_orders']) {
    const r = await c.callTool({ name, arguments: {} })
    assert.equal(r.isError, true, name)
    assert.match(text(r), /Цифр нет/)
    assert.doesNotMatch(text(r), /\d{3,}\s*₽/)
  }
})

test('an answer carrying a person is refused', async () => {
  mode = 'person'
  const c = await connect(vseZakazyServer(createOrchClient(sock)))
  const r = await c.callTool({ name: 'vz_orders', arguments: {} })
  assert.equal(r.isError, true)
  assert.doesNotMatch(text(r), /clientName/)
})

test('a dead socket says the panel is unavailable', async () => {
  const c = await connect(vseZakazyServer(createOrchClient(join(dir, 'none.sock'))))
  const r = await c.callTool({ name: 'vz_sum', arguments: {} })
  assert.equal(r.isError, true)
  assert.match(text(r), /недоступна/)
})

// ── balance ────────────────────────────────────────────────────────────────

test('balance: no source → says so, no amount', async () => {
  const c = await connect(balanceServer([]))
  const r = await c.callTool({ name: 'balance_read', arguments: {} })
  assert.equal(r.isError, true)
  assert.match(text(r), /не подключён/)
  assert.doesNotMatch(text(r), /\d/)
})

test('balance: calls the source and returns its amount, currency and time', async () => {
  let calls = 0
  const c = await connect(balanceServer([{ id: 'a', label: 'Счёт А', read: async () => (calls++, { amount: 1234.5, currency: 'RUB' }) }]))
  const r = await c.callTool({ name: 'balance_read', arguments: {} })
  assert.equal(calls, 1)
  assert.match(text(r), /Счёт А: 1234\.5 RUB, получено 20\d\d-/)
  await c.callTool({ name: 'balance_read', arguments: {} })
  assert.equal(calls, 2, 'read again each time, never cached')
})

test('balance: a failing source is reported, with no remembered amount', async () => {
  const ok = { id: 'a', label: 'А', read: async () => ({ amount: 10, currency: 'RUB' }) }
  const bad = { id: 'b', label: 'Б', read: async () => { throw new Error('boom secret-token') } }
  const r = await readBalances([ok, bad])
  assert.equal(r.accounts[1].ok, false)
  assert.equal(r.total, null, 'no total when one is missing')
  assert.doesNotMatch(JSON.stringify(r), /secret-token/)
  const only = await readBalances([bad])
  assert.equal(only.ok, false)
})

test('balance: total only for one currency; two currencies stay apart', async () => {
  const mk = (id, amount, currency) => ({ id, label: id, read: async () => ({ amount, currency }) })
  assert.deepEqual((await readBalances([mk('a', 1, 'RUB'), mk('b', 2, 'RUB')])).total, { amount: 3, currency: 'RUB' })
  assert.equal((await readBalances([mk('a', 1, 'RUB'), mk('b', 2, 'USD')])).total, null)
})

test('balance: garbage from a source is not an amount', async () => {
  const r = await readBalances([{ id: 'a', label: 'А', read: async () => ({ amount: 'много', currency: 'RUB' }) }])
  assert.equal(r.accounts[0].ok, false)
})

// ── the voice path: nothing on the page takes these questions before the model ──

test('balance and order-sum phrases are not answered by a page template; they go to the model with its tools', async () => {
  for (const said of ['Сколько у меня на балансе?', 'Какой баланс сейчас', 'Сколько денег осталось', 'Какая сумма заказов за октябрь', 'Сколько стоит заказ 27504']) {
    assert.equal(localAnswer(said, { now: new Date(), voice: 'Руслан (Piper)', connected: true }), null, said)
    const route = await routePhrase(said, {
      calendarWaiting: () => false,
      calendar: async () => false,
      music: () => null,
      playMusic: async () => {},
      stale: () => false,
      local: (s) => localAnswer(s, { now: new Date(), voice: 'Руслан (Piper)', connected: true }),
      sayLocal: async () => {},
    })
    assert.equal(route, 'model', said)
  }
})
