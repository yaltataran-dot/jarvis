import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createOrchClient } from '../bridge/instagramOrch.mjs'
import { analyze, measure, mskDay, periodOf, vseZakazyServer, vzAnalyze, vzSources } from '../bridge/vseZakazyOrch.mjs'

const O = (id, tripAt, o = {}) => ({ id, section: 'all', statusNorm: 'completed_by_driver', statusRaw: 'Завершен', tripAt, tariff: 'Стандарт', priceKind: 'numeric', priceRub: 1000, commissionPct: 15, fromCity: 'Химки', toCity: 'Москва', firstSeenAt: '2026-10-27T10:00:00.000Z', ...o })
const REC = [
  O('1', '2026-10-01T10:00'),
  O('2', '2026-10-01T18:00', { priceRub: 3000, tariff: 'Срочный' }),
  O('3', '2026-10-02T09:00', { priceKind: 'on_request', priceRub: undefined, commissionPct: undefined }),
  O('4', '2026-09-30T23:30', { statusNorm: 'closed', statusRaw: 'Закрыт', priceRub: 500, toCity: undefined }),
  O('5', '2026-10-28T12:00', { statusNorm: 'in_progress', statusRaw: 'Выполняется', priceRub: 70000, statusChangedAt: '2026-10-27T21:30:00.000Z' }),
]

test('Moscow days: 23:30 UTC on the 27th is already the 28th in Moscow; periods are relative to the Moscow day', () => {
  assert.equal(mskDay('2026-10-27T21:30:00.000Z'), '2026-10-28')
  assert.equal(mskDay('2026-10-27T20:59:00.000Z'), '2026-10-27')
  assert.deepEqual(periodOf('last_7_days', '2026-10-28'), ['2026-10-22', '2026-10-28'])
  assert.deepEqual(periodOf('last_month', '2026-03-05'), ['2026-02-01', '2026-02-28'])
  assert.deepEqual(periodOf('last_week', '2026-10-28'), ['2026-10-19', '2026-10-25'])
  assert.deepEqual(periodOf('this_week', '2026-10-28'), ['2026-10-26', '2026-10-28'])
})

test('measure adds numeric prices only; the others are counted apart, not as zeros', () => {
  const m = measure(REC.slice(0, 3))
  assert.equal(m.count, 3)
  assert.equal(m.withNumericPrice, 2)
  assert.equal(m.withoutNumericPrice, 1)
  assert.equal(m.sumRub, 4000)
  assert.equal(m.avgRub, 2000)
  assert.equal('estimatedCommissionRub' in m, false, 'no company income until the owner confirms what the percent is')
  assert.equal(measure([REC[2]]).sumRub, null, 'no numeric price → no sum, not 0')
})

test('period + grouping: a day boundary is the trip date; groups come out in date order', () => {
  const r = analyze(REC, { from: '2026-10-01', to: '2026-10-02', groupBy: 'day' }, { today: '2026-10-28' })
  assert.equal(r.totals.count, 3)
  assert.deepEqual(r.groups.map((g) => [g.key, g.count]), [['2026-10-01', 2], ['2026-10-02', 1]])
  assert.equal(analyze(REC, { groupBy: 'tariff' }, { today: '2026-10-28' }).groups[0].key, 'Стандарт')
  assert.deepEqual(analyze(REC, { groupBy: 'month' }, { today: '2026-10-28' }).groups.map((g) => g.key), ['2026-09', '2026-10'])
  assert.ok(analyze(REC, { groupBy: 'route' }, { today: '2026-10-28' }).groups.some((g) => g.key === 'Химки → ?'))
  assert.ok(analyze(REC, { groupBy: 'price_band' }, { today: '2026-10-28' }).groups.some((g) => g.key === 'от 50 000 ₽'))
})

test('comparing two periods gives both and the difference', () => {
  const r = analyze(REC, { from: '2026-10-01', to: '2026-10-31', compare: ['2026-09-01', '2026-09-30'] }, { today: '2026-10-28' })
  assert.equal(r.totals.count, 4)
  assert.equal(r.compare.totals.count, 1)
  assert.deepEqual([r.compare.delta.count, r.compare.delta.countPct], [3, 300])
})

test('another date than the trip date: records without it are left out and counted', () => {
  const r = analyze(REC, { dateField: 'status_changed', from: '2026-10-28', to: '2026-10-28' }, { today: '2026-10-28' })
  assert.equal(r.totals.count, 1)
  assert.equal(r.noDateCount, 4)
})

test('top orders: biggest first, only numeric prices', () => {
  const r = analyze(REC, { topOrders: 2 }, { today: '2026-10-28' })
  assert.deepEqual(r.top.map((o) => o.id), ['5', '2'])
})

// ---- through MCP, on a stand-in for the panel's socket ----------------------------------------------------------

let dir, sock, srv, seen, mode
const ALL = Array.from({ length: 120 }, (_, i) => O(String(100 + i), '2026-10-05T10:00', { priceRub: 10 }))
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vzan-'))
  sock = join(dir, 's.sock')
  srv = createServer((req, res) => {
    seen.push(req.url)
    const u = new URL(req.url, 'http://x')
    const send = (code, body) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(body)))
    if (mode === 'down') return send(500, { error: 'сбой' })
    if (u.pathname === '/vz/meta') return send(200, { updatedAt: '2026-10-28T09:00:00.000Z', stale: false, complete: true })
    const limit = Number(u.searchParams.get('limit')), off = Number(u.searchParams.get('offset') ?? 0)
    const rows = mode === 'person' ? [{ ...ALL[0], phone: '+7000' }] : mode === 'pay' ? [{ ...ALL[0], paymentMethod: 'card' }] : ALL
    const part = rows.slice(off, off + limit)
    send(200, { basis: 'дата поездки', updatedAt: '2026-10-28T09:00:00.000Z', stale: false, complete: true, filter: {}, total: mode === 'cut' ? 500 : rows.length, orders: part, truncated: mode === 'cut' ? true : off + part.length < rows.length })
  })
  await new Promise((ok) => srv.listen(sock, ok))
})
after(() => { srv.close(); rmSync(dir, { recursive: true, force: true }) })
beforeEach(() => { seen = []; mode = 'ok' })

const connect = async () => {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await vseZakazyServer(createOrchClient(sock)).instance.connect(a)
  const c = new Client({ name: 't', version: '1' })
  await c.connect(b)
  return c
}
const body = (r) => JSON.parse(r.content[0].text.slice(r.content[0].text.indexOf('{')))

test('vz_analyze reads every page, calculates, and says how much it read', async () => {
  const c = await connect()
  const r = await c.callTool({ name: 'vz_analyze', arguments: { group_by: 'status' } })
  const j = body(r)
  assert.equal(seen.filter((u) => u.startsWith('/vz/orders')).length, 3, '120 records, 50 a page')
  assert.deepEqual(j.read, { ordersRead: 120, ordersMatchingServerFilter: 120, complete: true })
  assert.equal(j.totals.sumRub, 1200)
  assert.ok(j.limitations.some((l) => /нет даты создания/.test(l)), 'says what the source lacks')
})

test('server-side filters go to the panel as they are; a named period is turned into Moscow dates', async () => {
  const c = await connect()
  await c.callTool({ name: 'vz_analyze', arguments: { status: 'closed', tariff: 'Срочный', priceMin: 100, period: 'last_7_days' } })
  assert.match(seen[0], /status=closed/)
  assert.match(seen[0], /tariff=%D0%A1%D1%80%D0%BE%D1%87%D0%BD%D1%8B%D0%B9/)
  assert.match(seen[0], /priceMin=100/)
  const bad = await c.callTool({ name: 'vz_analyze', arguments: { period: 'today', from: '2026-10-01' } })
  assert.equal(bad.isError, true)
})

test('a partial read is never presented as complete', async () => {
  mode = 'cut'
  const c = await connect()
  const j = body(await c.callTool({ name: 'vz_analyze', arguments: {} }))
  assert.equal(j.read.complete, false)
  assert.ok(j.limitations.some((l) => /итоги неполные/.test(l)))
})

test('a failing panel gives no figure; a person in the answer is refused; vz_meta works', async () => {
  const c = await connect()
  mode = 'down'
  const down = await c.callTool({ name: 'vz_analyze', arguments: {} })
  assert.equal(down.isError, true)
  assert.match(down.content[0].text, /Цифр нет/)
  mode = 'person'
  assert.equal((await c.callTool({ name: 'vz_analyze', arguments: {} })).isError, true)
  mode = 'ok'
  assert.match((await c.callTool({ name: 'vz_meta', arguments: {} })).content[0].text, /"stale": false/)
})

test('a dead socket says the panel is unavailable', async () => {
  const r = await vzAnalyze(createOrchClient(join(dir, 'none.sock')), {})
  assert.equal(r.isError, true)
  assert.match(r.content[0].text, /недоступна/)
})

test('the model sees the earlier tools too', async () => {
  const names = (await (await connect()).listTools()).tools.map((t) => t.name).sort()
  for (const n of ['vz_stats', 'vz_count', 'vz_orders', 'vz_sum', 'vz_analyze', 'vz_meta']) assert.ok(names.includes(n), n)
})

test('vz_sources says, per category, what the data holds and what it does not — from the fields a live record carries', async () => {
  const j = JSON.parse((await vzSources(createOrchClient(sock))).content[0].text)
  const by = Object.fromEntries(j.categories.map((c) => [c.category, c]))
  assert.equal(by.order.available, true)
  for (const k of ['driver', 'client', 'phone', 'created', 'payment', 'finance', 'notifications', 'income']) {
    assert.equal(by[k].available, false, k)
    assert.ok(by[k].why && by[k].needs, `${k} says why and what it needs`)
  }
  // The panel one day adds a field: the answer follows, with no change here.
  mode = 'pay'
  const later = JSON.parse((await vzSources(createOrchClient(sock))).content[0].text)
  assert.equal(later.categories.find((c) => c.category === 'payment').available, true)
})

test('vz_sources with the panel down gives no map, only the reason', async () => {
  mode = 'down'
  const r = await vzSources(createOrchClient(sock))
  assert.equal(r.isError, true)
})
