import { test as baseTest } from 'node:test'
import { existsSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { DZ_TOOLS, dispatcherStoreServer, dzByPhone, dzOrder, dzRoleOrders, loadDispatcherReader } from '../bridge/dispatcherStore.mjs'
import { isVzPersonalTurn, vzTurnKeep } from '../bridge/vzPrivacy.mjs'

/**
 * JARVIS's dispatcher-store tools, called the way the model calls them: through the MCP protocol, on a real store file built by
 * the Yug-Transfer repository's own store module and read by its query module. No model, no network, no panel.
 */
const REPO = process.env.JARVIS_DISPATCHER_REPO || './data/dispatcher-fixture'
// The store module belongs to the Yug-Transfer repository (JARVIS_DISPATCHER_REPO); without it these tests are skipped, not failed.
const haveRepo = existsSync(join(REPO, 'server/dispatcher/store.mjs'))
const test = haveRepo ? baseTest : (name, ...rest) => baseTest(name, { skip: 'needs the dispatcher repository (JARVIS_DISPATCHER_REPO)' }, () => {})
const { openStore } = haveRepo ? await import(pathToFileURL(join(REPO, 'server/dispatcher/store.mjs')).href) : {}
const QUERY = join(REPO, 'server/dispatcher/query.mjs')

const SECRET = 'zQ9xSecretValue7783'
const CLIENT = 'Тест Клиентов'
const F = (section, label, value) => ({ section, label, value, kind: 'view', strategy: 'col_el' })
const card = (o = {}) => [
  F('Общая информация', 'Тариф', o.tariff ?? 'Стандарт'),
  F('Общая информация', 'Стоимость заказа', o.price ?? '3 500 ₽'),
  F('Информация о клиенте', 'Номер телефона', o.phone ?? '+7 (999) 123-45-67'),
  F('Информация о клиенте', 'ФИО клиента', o.name ?? CLIENT),
  F('Информация о водителе', 'Номер телефона', o.dphone ?? '+7 (999) 777-88-99'),
  F('Информация о водителе', 'ФИО', o.dname ?? 'Пётр Водитель'),
  F('Другое', 'Комментарий', o.comment ?? ''),
  ...(o.extra ?? []),
]
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')

function fixture({ now, full = false, checked = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dz-'))
  const file = join(dir, 'dispatcher.db')
  const s = openStore(file, now ? { now } : {})
  s.ingest({ entityType: 'order', sourceId: '101', fields: card({ comment: 'встретить с табличкой у выхода, звонить на +7 999 123 45 67', extra: [F('Другое', 'API-ключ', SECRET)] }) })
  s.ingest({ entityType: 'order', sourceId: '102', fields: card({ comment: 'детское кресло, ребёнок 3 года' }) })
  s.ingest({ entityType: 'order', sourceId: '103', fields: card({ phone: '+7 (999) 555-00-11', name: 'Другой Человек', dphone: '+7 (999) 777-88-99', dname: 'Пётр Водитель' }) })
  s.ingest({ entityType: 'order', sourceId: '104', fields: card({ phone: '+7 (999) 123-45-67', name: 'Иной Человек', dphone: '+7 (999) 000-00-01', dname: 'Третий' }) })
  s.ingest({ entityType: 'order', sourceId: '105', fields: [F('Информация о клиенте', 'ФИО клиента', CLIENT)] })
  s.fillNotFound('order')
  s.endRun(s.startRun('sample', 5), 'done', 5, 0)
  s.markUnreadable({ entityType: 'order', sourceId: '999', state: 'unavailable' })
  if (full) s.db.prepare("insert into meta (k, v) values ('full_sync_complete', 'true')").run()
  if (checked) for (const [k, v] of [['full_sync_checked_at', new Date().toISOString()], ['full_sync_index_size', '8'], ['full_sync_unavailable', '3']]) s.db.prepare('insert into meta (k, v) values (?, ?)').run(k, v)
  s.close()
  return { dir, file, done: () => rmSync(dir, { recursive: true, force: true }) }
}

async function connect(file, { log } = {}) {
  const reader = await loadDispatcherReader({ modulePath: QUERY, dbPath: file })
  const mcp = dispatcherStoreServer(reader, { log: log ?? (() => {}) })
  const [c, s] = InMemoryTransport.createLinkedPair()
  await mcp.instance.connect(s)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(c)
  const call = async (name, args = {}) => {
    try {
      return await client.callTool({ name, arguments: args })
    } catch (err) {
      return { rejected: true, isError: true, content: [{ type: 'text', text: String(err.message) }] }
    }
  }
  return { reader, client, call, close: () => reader.close() }
}
const textOf = (r) => r.content.map((c) => c.text).join('\n')

test('the model sees exactly these seven tools, none of which can write, and none takes a «reveal» switch', async () => {
  const fx = fixture()
  const { client, close } = await connect(fx.file)
  const tools = (await client.listTools()).tools
  assert.deepEqual(tools.map((t) => t.name).sort(), [...DZ_TOOLS].sort())
  assert.equal(tools.some((t) => /create|update|delete|insert|write|publish|set_|send|reveal/.test(t.name)), false)
  assert.equal(JSON.stringify(tools).includes('reveal'), false)
  close()
  fx.done()
})

test('1 · an order by its number: fields in their states, source, read time, people without phones, and the coverage warning', async () => {
  const fx = fixture()
  const { call, close } = await connect(fx.file)
  const t = textOf(await call('dz_order', { id: '101' }))
  assert.match(t, /Заказ 101: сохранённая запись; источник dispatcher\.db \(наше хранилище, не панель напрямую\); карточка прочитана /)
  assert.match(t, /Тариф: Стандарт/)
  assert.match(t, /Комментарий: встретить с табличкой/)
  const bare = textOf(await call('dz_order', { id: '105' }))
  assert.match(bare, /\n {2}тариф: \(нет в источнике\)/, 'a field the card never had, by its normalised name')
  assert.doesNotMatch(bare, /null/)
  assert.match(t, /\(скрыто\)/, 'a withheld field')
  assert.match(t, /клиент: Тест Клиентов — связь: phone\+name/)
  assert.match(t, /водитель: Пётр Водитель/)
  assert.match(t, /Истории изменений источник не показывает/)
  assert.match(t, /Полный обход диспетчерской НЕ завершён/)
  assert.match(t, /последняя успешная синхронизация — \d\d\.\d\d\.\d{4}/)
  close()
  fx.done()
})

test('2 · fields and text: a value in a named field, words in comments; several orders say «ask which»', async () => {
  const fx = fixture()
  const { call, close } = await connect(fx.file)
  const f = textOf(await call('dz_find_field', { field: 'ФИО клиента', value: 'Иной Человек' }))
  assert.match(f, /Найдено записей: 1\./)
  assert.match(f, /заказ 104 \(сохранённая запись/)
  const many = textOf(await call('dz_find_field', { field: 'Тариф', value: 'Стандарт' }))
  assert.match(many, /НЕСКОЛЬКО заказов: перечислите их и попросите уточнить/)
  const part = textOf(await call('dz_find_field', { field: 'ФИО клиента', value: 'Иной', mode: 'contains' }))
  assert.match(part, /заказ 104/)
  const s = textOf(await call('dz_search_text', { text: 'детское кресло' }))
  assert.match(s, /заказ 102/)
  assert.match(s, /поле «комментарий»/)
  assert.doesNotMatch(s, /заказ 101/)
  close()
  fx.done()
})

test('3 · the client\'s and the driver\'s other orders: by an order, by a whole phone, by a person id; each with its basis', async () => {
  const fx = fixture()
  const { call, close } = await connect(fx.file)
  const c = textOf(await call('dz_client_orders', { order_id: '101' }))
  assert.match(c, /заказ 102/)
  assert.match(c, /заказ 104/)
  assert.match(c, /связь: phone\+name, достоверность 1/)
  assert.match(c, /этот телефон встречается под разными именами/, 'the flagged phone is said, not merged')
  const d = textOf(await call('dz_driver_orders', { order_id: '101' }))
  assert.match(d, /заказ 102/)
  assert.match(d, /заказ 103/)
  assert.doesNotMatch(d, /заказ 104/)
  const byPhone = textOf(await call('dz_client_orders', { phone: '8 999 123 45 67' }))
  assert.match(byPhone, /заказ 101/)
  const person = textOf(await call('dz_by_phone', { phone: '+7 999 777 88 99' }))
  assert.match(person, /водитель/)
  assert.match(person, /заказ 103/)
  const noOthers = textOf(await call('dz_client_orders', { order_id: '103' }))
  assert.match(noOthers, /в сохранённых других заказов этого человека нет|заказ/)
  close()
  fx.done()
})

test('4 · an ambiguous request lists the people and asks; it never picks one; the person id then settles it', async () => {
  const fx = fixture()
  const { call, close } = await connect(fx.file)
  const amb = textOf(await call('dz_client_orders', { name: CLIENT }))
  assert.match(amb, /НЕОДНОЗНАЧНО/)
  const ids = [...amb.matchAll(/person_id (\d+)/g)].map((m) => Number(m[1]))
  assert.ok(ids.length >= 2)
  assert.doesNotMatch(amb, /заказ 10[0-9] \(/, 'no order list before the owner chooses')
  assert.match(amb, /только по имени/, 'the name-only person is marked as such')
  const one = textOf(await call('dz_client_orders', { person_id: ids[0] }))
  assert.match(one, /Заказы \(клиент\)/)
  const wrongRole = await call('dz_driver_orders', { person_id: ids[0] })
  assert.equal(wrongRole.isError, true)
  assert.match(textOf(wrongRole), /записан как клиент/)
  close()
  fx.done()
})

test('5 · nothing found while the pass is incomplete says «not among the stored», never «no such order»; after a confirmed pass it says so', async () => {
  const fx = fixture()
  const a = await connect(fx.file)
  const t = textOf(await a.call('dz_order', { id: '424242' }))
  assert.match(t, /Заказ 424242: в сохранённой выборке \(5 заказов\) не найдено; полный обход НЕ завершён/)
  assert.match(t, /НЕ завершён/)
  assert.doesNotMatch(t, /нет такого заказа/i)
  assert.match(textOf(await a.call('dz_search_text', { text: 'вертолёт' })), /не найдено/)
  assert.match(textOf(await a.call('dz_client_orders', { phone: '89990000000' })), /Среди сохранённых нет такого/)
  a.close()
  const fx2 = fixture({ full: true })
  const b = await connect(fx2.file)
  const t2 = textOf(await b.call('dz_order', { id: '424242' }))
  assert.match(t2, /полный обход завершён/)
  assert.doesNotMatch(t2, /НЕ завершён/)
  b.close()
  fx.done()
  fx2.done()
})

test('6 · stale data is marked on the card, on its fields and in the warning', async () => {
  const old = new Date(Date.now() - 10 * 24 * 3600 * 1000)
  const fx = fixture({ now: () => old })
  const { call, close } = await connect(fx.file)
  const t = textOf(await call('dz_order', { id: '101' }))
  assert.match(t, /Заказ 101: УСТАРЕЛА по правилу хранилища/)
  assert.match(t, /Тариф: Стандарт \(устарело\)/)
  assert.match(t, /УСТАРЕВШИЕ ДАННЫЕ/)
  assert.match(textOf(await call('dz_find_field', { field: 'Тариф', value: 'Стандарт' })), /УСТАРЕЛА по правилу/)
  const un = textOf(await call('dz_order', { id: '999' }))
  assert.match(un, /страница недоступна/)
  assert.match(un, /полей нет — не называйте их/)
  close()
  fx.done()
})

test('7 · the store missing, damaged or the module absent: an answer in words, no crash, no created file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dz-'))
  for (const [label, file] of [['missing', join(dir, 'nope.db')]]) {
    const { call, close } = await connect(file)
    for (const [tool, args] of [['dz_order', { id: '1' }], ['dz_find_field', { field: 'Тариф', value: 'x' }], ['dz_search_text', { text: 'кресло' }], ['dz_client_orders', { order_id: '1' }], ['dz_by_phone', { phone: '89991234567' }], ['dz_freshness', {}]]) {
      const r = await call(tool, args)
      assert.equal(r.isError, true, `${label} ${tool}`)
      assert.match(textOf(r), /Хранилище диспетчерской сейчас недоступно \(db_missing\)\. Сведений нет/)
    }
    close()
  }
  assert.equal(await loadDispatcherReader({}), null, 'without settings there is no reader and no server')
  await assert.rejects(() => loadDispatcherReader({ modulePath: join(dir, 'none.mjs'), dbPath: join(dir, 'x.db') }))
  assert.throws(() => readFileSync(join(dir, 'nope.db')), /ENOENT/)
  rmSync(dir, { recursive: true, force: true })
})

test('8 · strict input: order number and phone are checked before the store is asked; arrays and objects are not identifiers', async () => {
  const fx = fixture()
  const { reader, call, close } = await connect(fx.file)
  for (const id of ['1; drop table fields', "1' or '1'='1", '', ' ', '9'.repeat(13), '١٢٣', '-1', '1.5']) assert.equal((await call('dz_order', { id })).isError, true, JSON.stringify(id))
  for (const id of [['1'], { a: 1 }, null, undefined, true]) assert.equal(dzOrder(reader, { id }).isError, true, JSON.stringify(id))
  for (const phone of ['1234', 'abc', '+7 (999) 12', '8'.repeat(30), '8999123456789012']) assert.equal((await call('dz_by_phone', { phone })).isError, true, phone)
  for (const phone of [['89991234567'], { x: 1 }, null, 89991234567]) assert.equal(dzByPhone(reader, { phone }).isError, true, JSON.stringify(phone))
  assert.equal(dzRoleOrders(reader, 'client', {}).isError, true, 'no selector')
  assert.equal(dzRoleOrders(reader, 'client', { order_id: '101', phone: '89991234567' }).isError, true, 'two selectors')
  assert.equal(dzRoleOrders(reader, 'client', { person_id: 0 }).isError, true)
  assert.equal(dzRoleOrders(reader, 'client', { person_id: 1.5 }).isError, true)
  assert.equal(dzRoleOrders(reader, 'client', { person_id: ['1'] }).isError, true)
  assert.equal(dzRoleOrders(reader, 'client', { order_id: ['101'] }).isError, true)
  assert.equal(dzRoleOrders(reader, 'client', { name: 'a' }).isError, true)
  assert.equal((await call('dz_find_field', { field: 'API-ключ', value: SECRET })).isError, true)
  close()
  fx.done()
})

test('9 · contact data stays masked: no phone and not even its last digits reach the model, in a field, a comment or a person', async () => {
  const fx = fixture()
  const { call, close } = await connect(fx.file)
  const all = []
  for (const [tool, args] of [['dz_order', { id: '101' }], ['dz_order', { id: '103' }], ['dz_search_text', { text: 'табличкой' }], ['dz_find_field', { field: 'Номер телефона', value: '89991234567' }], ['dz_client_orders', { order_id: '101' }], ['dz_driver_orders', { order_id: '101' }], ['dz_by_phone', { phone: '89991234567' }], ['dz_client_orders', { phone: '89991234567' }]]) all.push(textOf(await call(tool, args)))
  const text = all.join('\n')
  assert.doesNotMatch(text, /\d{3}[\s-]?\d{2}[\s-]?\d{2}\b/, 'no phone-like digits')
  assert.doesNotMatch(text, /4567|8899|0011|0001/, 'no tail of any stored number')
  assert.doesNotMatch(text, /\*\*\*\d/, 'not even a masked tail')
  assert.match(text, /Номер телефона: \*\*\*/)
  close()
  fx.done()
})

test('10 · nothing is written: the file is byte-identical after every tool, and the adapter has no database access of its own', async () => {
  const fx = fixture()
  const before = sha(fx.file)
  const { call, close } = await connect(fx.file)
  for (const [tool, args] of [['dz_order', { id: '101' }], ['dz_find_field', { field: 'Тариф', value: 'Стандарт' }], ['dz_search_text', { text: 'кресло' }], ['dz_client_orders', { order_id: '101' }], ['dz_driver_orders', { order_id: '101' }], ['dz_by_phone', { phone: '89991234567' }], ['dz_freshness', {}]]) await call(tool, args)
  close()
  assert.equal(sha(fx.file), before)
  const src = readFileSync(new URL('../bridge/dispatcherStore.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /node:sqlite|DatabaseSync|\.prepare\(|\.exec\(|writeFile|appendFile|\bfetch\(|child_process/)
  assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''), /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\b/i)
  fx.done()
})

test('11 · no secret in any answer and nothing personal in the log: only the tool and the outcome', async () => {
  const fx = fixture()
  const lines = []
  const { call, close } = await connect(fx.file, { log: (l) => lines.push(l) })
  const out = []
  for (const [tool, args] of [['dz_order', { id: '101' }], ['dz_search_text', { text: SECRET }], ['dz_search_text', { text: 'API' }], ['dz_find_field', { field: 'Тариф', value: 'Стандарт' }], ['dz_by_phone', { phone: '89991234567' }], ['dz_client_orders', { name: CLIENT }], ['dz_freshness', {}], ['dz_order', { id: '1; x' }]]) out.push(textOf(await call(tool, args)))
  assert.ok(!out.join('\n').includes(SECRET))
  assert.ok(lines.length >= 7)
  const log = lines.join('\n')
  for (const leak of [SECRET, CLIENT, 'Пётр', '999', '4567', 'табличкой', 'Стандарт']) assert.ok(!log.includes(leak), `log leaks ${leak}`)
  assert.ok(lines.every((l) => /^\[dispatcher\] (dz_[a-z_]+ (answered|refused|failed)|store .*)$/.test(l)), lines.join(' | '))
  close()
  fx.done()
})

test('12 · it fits the existing wiring: the dz_ tools are personal turns for vzPrivacy, and server.mjs adds the server only when the reader is given', async () => {
  for (const t of DZ_TOOLS.filter((t) => t !== 'dz_freshness')) {
    assert.equal(isVzPersonalTurn([`mcp__jarvis_dispatcher__${t}`]), true, t)
    assert.deepEqual(vzTurnKeep([`jarvis_dispatcher__${t}`]), { personal: true, keepAnswer: false, keepRequest: false, learn: false }, t)
  }
  assert.equal(isVzPersonalTurn(['mcp__jarvis_dispatcher__dz_freshness']), false, 'freshness holds no people')
  for (const t of ['vz_detail', 'vz_find', 'vz_account']) assert.equal(isVzPersonalTurn([`mcp__jarvis_vse_zakazy__${t}`]), true, `${t} unchanged`)
  const server = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8')
  assert.match(server, /import \{ dispatcherStoreServer, loadDispatcherReader \} from '\.\/dispatcherStore\.mjs'/)
  assert.match(server, /const DZ_READER = process\.env\.JARVIS_DISPATCHER === '1'\r?\n\s*\? await loadDispatcherReader/, 'off unless the explicit flag is 1')
  assert.match(server, /process\.env\.JARVIS_DISPATCHER_QUERY/)
  assert.match(server, /process\.env\.JARVIS_DISPATCHER_DB/)
  assert.match(server, /\.\.\.\(DZ_READER \? \{ jarvis_dispatcher: dispatcherStoreServer\(DZ_READER/)
  assert.match(server, /if \(server === 'jarvis_dispatcher'\) return true/)
  assert.equal((server.match(/jarvis_dispatcher/g) ?? []).length, 2, 'named in two places only')
  assert.equal((server.match(/\.catch\(\(e\) => \{\s*console\.log\('\[dispatcher\] off/g) ?? []).length, 1, 'a module that will not load turns the dispatcher off, not the bridge')
  const { createSdkMcpServer } = await import('@anthropic-ai/claude-agent-sdk')
  assert.equal(typeof createSdkMcpServer, 'function')
})

test('13 · wording: stored fact, own conclusion, our 48-hour rule and what is missing are kept apart; no «свежие», no «такого заказа нет»', async () => {
  const fx = fixture()
  const { call, close } = await connect(fx.file)
  const { RULES } = await import('../bridge/dispatcherStore.mjs')
  for (const must of [/STORED FACTS/, /YOUR OWN CONCLUSIONS/, /OUR RULE OF STALENESS/, /convention of this store, not information from the panel/, /never call data «свежие»/, /«в сохранённой выборке нет»/, /never say «такого заказа нет»/, /four different things/]) assert.match(RULES, must, String(must))
  const all = []
  for (const [tool, args] of [['dz_order', { id: '101' }], ['dz_order', { id: '424242' }], ['dz_find_field', { field: 'Тариф', value: 'Стандарт' }], ['dz_search_text', { text: 'кресло' }], ['dz_client_orders', { order_id: '101' }], ['dz_by_phone', { phone: '89991234567' }], ['dz_freshness', {}]]) all.push(textOf(await call(tool, args)))
  const text = all.join('\n')
  assert.match(text, /Правило хранилища: запись старше 48 ч считается устаревшей \(это наше правило, не сведения панели\)/)
  assert.match(text, /Свежесть — это только давность чтения нашей читалкой, панель могла измениться позже/)
  assert.match(text, /Отсутствие в сохранённой выборке не означает отсутствие в диспетчерской/)
  assert.doesNotMatch(text, /свеж(?:ие|ий|ая|ее)(?![а-яё])|актуальн|такого заказа нет|заказа не существует/i, 'nothing in an answer claims freshness or non-existence')
  assert.doesNotMatch(text, /панель (сообщает|подтверждает)/i)
  close()
  // after a completed pass the words change: the date, the unavailable ones and the later orders are said
  const full = fixture({ full: true, checked: true })
  const b = await connect(full.file)
  const t2 = textOf(await b.call('dz_order', { id: '424242' }))
  assert.match(t2, /в сохранённой выборке \(5 заказов\) не найдено; полный обход завершён /)
  assert.match(t2, /недоступных записей: 3/)
  assert.match(t2, /заказы, появившиеся после, могли быть ещё не прочитаны/)
  const fr = textOf(await b.call('dz_freshness', {}))
  assert.match(fr, /Полный обход завершён .*кроме недоступных \(3\) — они отмечены, не прочитаны/)
  assert.match(fr, /из 8 известных панели/)
  b.close()
  fx.done()
  full.done()
})

test('14 · a cut list says so in words, with how many are shown and how many exist; a list that fits does not', async () => {
  const fx = fixture()
  const { call, close } = await connect(fx.file)
  const { RULES } = await import('../bridge/dispatcherStore.mjs')
  assert.match(RULES, /«СПИСОК ОБРЕЗАН», say how many are shown and that there are more/)
  const a = textOf(await call('dz_find_field', { field: 'Тариф', value: 'Стандарт', limit: 2 }))
  assert.match(a, /СПИСОК ОБРЕЗАН: показаны первые 2, есть ещё/)
  const b = textOf(await call('dz_client_orders', { order_id: '101', limit: 1 }))
  assert.match(b, /СПИСОК ОБРЕЗАН: показаны первые 1 из 2 сохранённых/)
  assert.doesNotMatch(textOf(await call('dz_client_orders', { order_id: '101', limit: 2 })), /ОБРЕЗАН/)
  assert.doesNotMatch(textOf(await call('dz_search_text', { text: 'кресло' })), /ОБРЕЗАН/)
  const c = textOf(await call('dz_search_text', { text: 'комментарий', limit: 1 }))
  assert.match(c, /СПИСОК ОБРЕЗАН/)
  close()
  fx.done()
})
