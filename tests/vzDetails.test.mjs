import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createOrchClient } from '../bridge/instagramOrch.mjs'
import { vseZakazyServer, vzAccount, vzDetail, vzFind, vzSources } from '../bridge/vseZakazyOrch.mjs'
import { openKnowledge } from '../bridge/knowledge.mjs'
import { createMemory } from '../bridge/memory.mjs'
import { extract } from '../bridge/autolearn.mjs'

/** The tools for order-page details and the cabinet, on a stand-in for the panel's socket: nothing real is read. */

const REC = { orderId: '27504', driverName: 'Выдуманов Пётр', clientName: 'Образцова Анна', phone: '••••1234', createdAt: '2026-10-29T09:12', takenAt: '2026-10-29T10:40', paymentMethod: 'Наличными', fetchedAt: '2026-10-28T10:00:00.000Z' }
const ACC = { balanceRub: 12345.5, pendingRub: 1000, bonusRub: 250, fetchedAt: '2026-10-28T10:00:00.000Z', ageMinutes: 3, stale: false }

let dir, sock, srv, seen, mode
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vzdet-'))
  sock = join(dir, 's.sock')
  srv = createServer((req, res) => {
    seen.push(req.url)
    const u = new URL(req.url, 'http://x')
    const send = (code, body) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(body)))
    if (mode === 'down') return send(500, { error: 'сбой' })
    if (u.pathname === '/vz/orders') return send(200, { updatedAt: '2026-10-28T09:00:00.000Z', stale: false, complete: true, total: 1, truncated: false, orders: [{ id: '1', tripAt: '2026-10-01T10:00' }] })
    if (u.pathname === '/vz/meta') return send(200, { updatedAt: '2026-10-28T09:00:00.000Z' })
    if (mode === 'missing') return send(404, { error: 'Нет такого адреса.' })
    if (mode === 'off') return send(200, { enabled: false, note: 'выключено' })
    const rec = mode === 'extra' ? { ...REC, phoneKey: 'a'.repeat(64) } : mode === 'address' ? { ...REC, fromAddress: 'улица Х' } : REC
    if (/^\/vz\/order\/\d+\/detail$/.test(u.pathname)) return u.pathname.includes('99999') ? send(404, { enabled: true, error: 'не прочитана', kind: 'not_stored' }) : send(200, { enabled: true, at: 'x', record: rec })
    if (u.pathname === '/vz/details') return send(200, { enabled: true, at: 'x', total: 1, returned: 1, truncated: false, records: [rec] })
    if (u.pathname === '/vz/account') return send(200, { enabled: true, at: 'x', account: mode === 'extra' ? { ...ACC, note: 'x' } : ACC })
    send(404, {})
  })
  await new Promise((ok) => srv.listen(sock, ok))
})
after(() => { srv.close(); rmSync(dir, { recursive: true, force: true }) })
beforeEach(() => { seen = []; mode = 'on' })

const orch = () => createOrchClient(sock)
const text = (r) => r.content.map((x) => x.text).join('\n')

test('vz_detail: the details of one order come back, with the rules for saying them', async () => {
  const r = await vzDetail(orch(), { id: '27504' })
  assert.deepEqual(seen, ['/vz/order/27504/detail'])
  assert.match(text(r), /Выдуманов Пётр/)
  assert.doesNotMatch(text(r), /1234/, 'no phone, not even its tail, whatever the panel sends')
  assert.match(text(r), /"phone": null/)
  assert.match(text(r), /телефона в ответах нет/)
  assert.equal((await vzDetail(orch(), { id: 'abc' })).isError, true)
  assert.equal(seen.length, 1, 'a bad number never reaches the panel')
})

test('vz_find: conditions go to the panel; a phone is its tail or whole digits only; no condition, no search', async () => {
  const r = await vzFind(orch(), { driver: 'Выдуманов', phone: '8 900 555 12 34' })
  assert.match(seen[0], /^\/vz\/details\?/)
  assert.match(seen[0], /driver=/)
  assert.match(seen[0], /phone=89005551234/)
  assert.match(text(r), /Найдено карточек: 1/)
  assert.equal((await vzFind(orch(), { phone: '12' })).isError, true)
  assert.equal((await vzFind(orch(), {})).isError, true)
  assert.equal((await vzFind(orch(), { limit: 5 })).isError, true, 'a limit is not a condition')
})

test('vz_account: three separate figures, the time, and the warning not to add or keep them', async () => {
  const r = await vzAccount(orch())
  assert.match(text(r), /"balanceRub": 12345.5/)
  assert.match(text(r), /Три разные величины/)
  assert.match(text(r), /Не сохранять в память/)
})

test('not connected on the panel: a clear reason, no data, for all three', async () => {
  mode = 'missing'
  for (const r of [await vzDetail(orch(), { id: '1' }), await vzFind(orch(), { driver: 'х' }), await vzAccount(orch())]) {
    assert.equal(r.isError, true)
    assert.match(text(r), /ещё не подключено/)
    assert.match(text(r), /не называйте их/)
  }
})

test('switched off by the owner: said as such, differently from "not connected"', async () => {
  mode = 'off'
  const r = await vzDetail(orch(), { id: '1' })
  assert.equal(r.isError, true)
  assert.match(text(r), /выключено владельцем/)
  assert.doesNotMatch(text(r), /ещё не подключено/)
})

test('an order that is not read yet is "not read", not an error of the panel', async () => {
  const r = await vzDetail(orch(), { id: '99999' })
  assert.equal(r.isError, true)
  assert.match(text(r), /не прочитана/)
})

test('an answer with a field beyond the allowed ones (phone key, address, a note) is refused whole', async () => {
  for (const m of ['extra', 'address']) {
    mode = m
    for (const r of [await vzDetail(orch(), { id: '1' }), await vzFind(orch(), { driver: 'х' })]) {
      assert.equal(r.isError, true, m)
      assert.doesNotMatch(text(r), /phoneKey|улица Х|aaaa/)
    }
  }
  mode = 'extra'
  assert.equal((await vzAccount(orch())).isError, true)
})

test('the panel down gives no data and no figures', async () => {
  mode = 'down'
  for (const r of [await vzDetail(orch(), { id: '1' }), await vzAccount(orch())]) assert.equal(r.isError, true)
})

test('vz_sources follows the panel: missing → off → on, per category', async () => {
  const state = async () => Object.fromEntries(JSON.parse(text(await vzSources(orch()))).categories.map((c) => [c.category, c]))
  mode = 'missing'
  let c = await state()
  assert.equal(c.driver.available, false)
  assert.match(c.driver.why, /страницы заказа/)
  mode = 'off'
  c = await state()
  assert.equal(c.driver.available, false)
  assert.match(c.driver.why, /выключено владельцем/)
  assert.equal(c.finance.available, false)
  mode = 'on'
  c = await state()
  for (const k of ['driver', 'client', 'payment', 'finance']) assert.equal(c[k].available, true, k)
  for (const k of ['phone', 'created', 'taken']) assert.equal(c[k].available, false, `${k}: an order page does not give it`)
  assert.equal(c.income.available, false, 'income and profit are not made available by this')
})

test('the model is offered the new tools next to the old ones', async () => {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await vseZakazyServer(orch()).instance.connect(a)
  const c = new Client({ name: 't', version: '1' })
  await c.connect(b)
  const names = (await c.listTools()).tools.map((t) => t.name)
  for (const n of ['vz_stats', 'vz_count', 'vz_orders', 'vz_sum', 'vz_analyze', 'vz_meta', 'vz_sources', 'vz_detail', 'vz_find', 'vz_account']) assert.ok(names.includes(n), n)
})

// ---- the memory keeps no phone ------------------------------------------------------------------------------------

test('the history keeps no phone number: dictated, written or with separators', () => {
  const d = mkdtempSync(join(dir, 'kb-'))
  const kb = openKnowledge({ dir: d })
  const mem = createMemory(kb)
  for (const said of ['Найди заказы по номеру 8 900 555-12-34', 'позвони +7 (900) 555 12 34 клиенту', 'номер 89005551234 записан', 'телефон 900.555.12.34']) {
    const e = mem.episodes.add({ project: 'jarvis', kind: 'request', summary: said })
    assert.match(e.summary, /\[телефон\]/, said)
    assert.doesNotMatch(e.summary, /555/, said)
  }
  const e = mem.episodes.add({ project: 'jarvis', kind: 'request', summary: 'Заказ 27504 стоит 10461 рубль, поездка 31.10.2026 в 12:30' })
  assert.match(e.summary, /27504/, 'an order number and a price are not a phone')
  assert.match(e.summary, /10461/)
  kb.close()
})

test('learning from talk skips a sentence with a phone number', () => {
  assert.equal(extract('Клиент звонил с номера 8 900 555-12-34, диспетчерская принимает заказы с 8 до 20').facts.length, 0)
  assert.equal(extract('Диспетчерская принимает заказы с 8 до 20 по Москве').facts.length, 1)
})

test('an answer built on personal details or the cabinet is not kept in the history (the guard is in the bridge)', () => {
  const src = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8')
  const guard = readFileSync(new URL('../bridge/vzPrivacy.mjs', import.meta.url), 'utf8')
  assert.match(guard, /__\(\?:vz_detail\|vz_find\|vz_account\)\$/)
  assert.match(guard, /личные сведения не сохраняются/)
  assert.match(src, /from '\.\/vzPrivacy\.mjs'/)
  assert.match(src, /said = keep\.keepAnswer \? answerExcerpt\(msg\.result\) : VZ_SAID/)
})
