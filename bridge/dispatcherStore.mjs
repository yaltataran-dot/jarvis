/**
 * The dispatcher's permanent store (Vse-Zakazy cards), as the model sees it: look an order up, search the stored fields and
 * comments, follow a client or a driver to their other orders, and say how fresh the store is.
 *
 * Every tool goes through `server/dispatcher/query.mjs` of the Yug-Transfer repository (passed in as `reader`): that module opens the
 * file read-only, so this one has no SQL, no path to the file and nothing that can write. The words below are the model's
 * only guide to what the store can and cannot say, so they say it plainly: a miss is "not among the stored orders", never
 * "there is no such order", until a full pass of the dispatcher is confirmed.
 *
 * People: the answer carries names, so these tools count as personal in vzPrivacy.mjs (no transcript, no memory of the
 * turn). Phones never reach the model: the reader masks them to «***1234» and the last four digits are cut here too.
 */

import { pathToFileURL } from 'node:url'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

export const DZ_TOOLS = ['dz_order', 'dz_find_field', 'dz_search_text', 'dz_client_orders', 'dz_driver_orders', 'dz_by_phone', 'dz_freshness']
const TEXT_MAX = 7000
const ORDER_ID = /^\d{1,12}$/
const PHONE_SHAPE = /^[+\d\s()-]{10,25}$/

const fail = (message) => ({ isError: true, content: [{ type: 'text', text: message }] })
const fmtDate = (iso) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? String(iso) : `${d.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })} МСК`
}
/** «***1234» -> «***»: the answer is kept with the conversation, and no part of a number may be in it. */
const noLastFour = (s) => String(s).replace(/\*\*\*\d{2,4}/g, '***')
/** Cut at a line, never in the middle of one. */
const clip = (text) => {
  if (text.length <= TEXT_MAX) return text
  const cut = text.slice(0, TEXT_MAX)
  return `${cut.slice(0, cut.lastIndexOf('\n'))}\n… (список обрезан: уточните запрос)`
}
const reply = (lines) => ({ content: [{ type: 'text', text: clip(noLastFour(lines.filter((l) => l !== null && l !== undefined).join('\n'))) }] })

export const RULES =
  'The permanent store of the «Юг-Трансфер» dispatcher (Vse-Zakazy order CARDS), read-only. Every fact you say must come from a dz_* answer of this turn. ' +
  'Phrases -> tools: «найди заказ 12345», «что известно об этом заказе» -> dz_order (the number is the one named in THIS conversation; if none, ask for it); ' +
  '«найди заказы этого клиента», «есть ли ещё заказы у этого клиента» -> dz_client_orders with order_id; «покажи заказы этого водителя» -> dz_driver_orders with order_id; ' +
  '«найди по телефону» -> dz_by_phone (the phone is what the owner said; never ask a tool for a phone); «найди по комментарию» or any words in a card -> dz_search_text; ' +
  'a value of a named field (tariff, status, a name) -> dz_find_field; «когда данные обновлялись» -> dz_freshness. Counts, sums and trends over the whole list stay with the vz_* tools. ' +
  'Keep four things apart in what you say. (1) STORED FACTS: values the answer lists are what our reader saved from the card when it read it («в сохранённой записи», with the read time) — not a live statement of the panel. ' +
  '(2) YOUR OWN CONCLUSIONS (a count, a comparison, "the same client", "most of them"): say they are your reading of the stored values («по сохранённым данным вижу»), never as something the panel states. ' +
  '(3) OUR RULE OF STALENESS: a record read more than the stated number of hours ago is marked stale. That is a convention of this store, not information from the panel: never call data «свежие», «актуальные» or «обновлены в панели» — say when it was read, and that by the store\'s rule it is not stale (or is), and that the panel may have changed since. ' +
  '(4) WHAT IS MISSING: «пусто» = the card shows the field empty; «нет в источнике» = the card has no such field; «скрыто» = withheld by policy; «недоступна» = the page could not be opened — these are four different things. ' +
  'A search that finds nothing means "not in the stored selection" («в сохранённой выборке нет»). While the answer says the full pass is NOT done, never say an order or a client does not exist, never say «такого заказа нет», and never say a client has no other orders: say «в сохранённой выборке других нет». Even after a completed pass say «на момент последнего обхода», and that records unavailable at the source are listed as such. ' +
  'When an answer lists several orders or people and asks to clarify, list them briefly and ask which one; never pick one yourself. A name alone does not make the same person. ' +
  'When an answer says «СПИСОК ОБРЕЗАН», say how many are shown and that there are more; never call a cut list "all of them" or "все". ' +
  'The source has no change history and no price table per tariff: do not claim either. Changes the store recorded between its own reads are the only history, and only when the answer lists them. ' +
  'Personal data: say only what the question needs; no phone, not even part of one; do not repeat names unasked.'

/** Load the reader module by path and open the store. Without both settings there is no dispatcher server. */
export async function loadDispatcherReader({ modulePath, dbPath, log = () => {} } = {}) {
  if (!modulePath || !dbPath) return null
  const mod = await import(pathToFileURL(modulePath).href)
  if (typeof mod.openQuery !== 'function') throw new Error('the dispatcher query module has no openQuery')
  const reader = mod.openQuery(dbPath)
  log(`[dispatcher] store ${reader.available ? 'open' : `unavailable (${reader.problem?.error})`}`)
  return reader
}

const UNAVAILABLE = new Set(['db_missing', 'db_corrupt', 'db_incomplete', 'db_error'])
/** A failed reader answer, in words; null when the answer is fine. */
function failureOf(r) {
  if (r?.ok) return null
  const code = r?.error ?? 'db_error'
  if (UNAVAILABLE.has(code)) return fail(`Хранилище диспетчерской сейчас недоступно (${code}). Сведений нет — не называйте их и не гадайте.`)
  if (code === 'field_not_allowed') return fail('Это поле не хранится и не выдаётся. Сведений нет.')
  return fail(`Запрос отклонён: ${String(r?.message ?? 'неверные параметры').slice(0, 160)}`)
}

/** What the model must hear with every answer: how much of the dispatcher is stored, when it was read, what is stale. */
function caveats(r, { staleCount = 0 } = {}) {
  const s = r.sync ?? {}
  const hours = s.staleAfterHours ?? 48
  return [
    `Хранилище: сохранено заказов ${s.ordersStored ?? 0}${s.indexSize ? ` из ${s.indexSize} известных панели` : ''}; последняя успешная синхронизация — ${s.lastSuccessfulRunAt ? fmtDate(s.lastSuccessfulRunAt) : 'не было'}; последнее чтение карточки — ${s.lastRecordReadAt ? fmtDate(s.lastRecordReadAt) : 'нет'}.`,
    s.fullSyncConfirmed
      ? `Полный обход завершён ${s.fullSyncCheckedAt ? fmtDate(s.fullSyncCheckedAt) : 'ранее'}: прочитаны все известные панели записи${s.unavailableAtSource ? `, кроме недоступных (${s.unavailableAtSource}) — они отмечены, не прочитаны` : ''}. Появившиеся позже заказы могут быть ещё не прочитаны.`
      : 'Полный обход диспетчерской НЕ завершён: сохранённые заказы — выборка, а не вся система. Отсутствие в сохранённой выборке не означает отсутствие в диспетчерской.',
    `Свежесть — это только давность чтения нашей читалкой, панель могла измениться позже. Правило хранилища: запись старше ${hours} ч считается устаревшей (это наше правило, не сведения панели).`,
    staleCount ? `УСТАРЕВШИЕ ДАННЫЕ (по правилу хранилища, старше ${hours} ч): записей ${staleCount} — скажите об этом и о времени чтения.` : null,
  ]
}

/** A list the reader cut at its limit must say so, with how many exist when that is known: a cut list is never "all of them". */
const cut = (r, shown) => (r.truncated ? ` СПИСОК ОБРЕЗАН: показаны первые ${shown}${r.totalStored ? ` из ${r.totalStored} сохранённых` : ', есть ещё'} — уточните запрос или попросите показать больше.` : '')

const TRUST_RU = { confirmed: 'сохранённая запись', stale: 'УСТАРЕЛА по правилу хранилища', unavailable: 'страница недоступна', error: 'ошибка чтения' }
const ROLE_RU = { client: 'клиент', driver: 'водитель' }

/** A field that was never on the card has no name as written, only the normalised one. */
function fieldLine(f) {
  const n = f.name ?? f.key
  switch (f.status) {
    case 'confirmed': return `  ${n}: ${f.value}`
    case 'stale': return `  ${n}: ${f.value} (устарело)`
    case 'empty': return `  ${n}: (пусто)`
    case 'absent': return `  ${n}: (нет в источнике)`
    case 'withheld': return `  ${n}: (скрыто)`
    case 'unchecked': return `  ${n}: (не проверено)`
    default: return `  ${n}: (недоступно)`
  }
}

/** The reader's remarks are English; the owner hears Russian. An unknown remark is passed through rather than lost. */
const NOTES = [
  [/more than one name/, 'этот телефон встречается под разными именами: связь по телефону, люди не объединены'],
  [/name-only link/, 'есть связь только по имени — она не показана: имя само по себе не делает человека тем же'],
  [/known by a name alone/, 'человек известен только по имени: возможны однофамильцы'],
  [/no (client|driver) is recorded/, 'в этом заказе такой человек не записан'],
]
const noteRu = (n) => NOTES.find(([re]) => re.test(n))?.[1] ?? n

/** A miss, in words: it is a miss in the STORED selection; never "no such record" while the whole dispatcher has not been read. */
const missText = (r, what) => {
  const s = r.sync ?? {}
  const tail = s.fullSyncConfirmed
    ? `полный обход завершён ${s.fullSyncCheckedAt ? fmtDate(s.fullSyncCheckedAt) : 'ранее'}${s.unavailableAtSource ? `, недоступных записей: ${s.unavailableAtSource}` : ''}; заказы, появившиеся после, могли быть ещё не прочитаны`
    : 'полный обход НЕ завершён — это не значит, что записи нет в диспетчерской'
  return `${what}: в сохранённой выборке (${s.ordersStored ?? 0} заказов) не найдено; ${tail}.`
}

const personLine = (p) =>
  `  ${ROLE_RU[p.role] ?? p.role}: ${p.name ?? 'имя не указано'} — связь: ${p.evidence}, достоверность ${p.confidence}${p.weak ? '; ТОЛЬКО по имени, не доказано, что это тот же человек' : ''}${p.ambiguous ? '; этот телефон встречается под разными именами' : ''}`

const origin = (m) => `заказ ${m.recordId} (${TRUST_RU[m.trust] ?? m.trust}, чтение ${m.readAt ? fmtDate(m.readAt) : 'нет данных'})`

/** @param {ReturnType<import('node:module')>|any} reader the object openQuery returned */
export function dzOrder(reader, { id } = {}) {
  if ((typeof id !== 'string' && typeof id !== 'number') || !ORDER_ID.test(String(id))) return fail('Номер заказа — число до 12 цифр.')
  const r = reader.order(String(id))
  const bad = failureOf(r)
  if (bad) return bad
  if (!r.found) return reply([missText(r, `Заказ ${id}`), ...caveats(r)])
  const bySection = new Map()
  for (const f of r.fields) bySection.set(f.section ?? 'Без раздела', [...(bySection.get(f.section ?? 'Без раздела') ?? []), f])
  return reply([
    `Заказ ${id}: ${TRUST_RU[r.trust] ?? r.trust}; источник ${r.provenance.source} (наше хранилище, не панель напрямую); карточка прочитана ${r.provenance.readAt ? fmtDate(r.provenance.readAt) : 'время неизвестно'}.`,
    r.trust === 'unavailable' ? 'Страница заказа не читается (удалена или недоступна): полей нет — не называйте их.' : null,
    ...[...bySection].flatMap(([section, fs]) => [`[${section}]`, ...fs.map(fieldLine)]),
    r.people.length ? 'Люди (имя и основание связи, телефонов нет):' : 'Клиент и водитель в карточке не определены.',
    ...r.people.map(personLine),
    r.history.length
      ? `Изменения, замеченные нашими чтениями: ${r.history.map((h) => `${h.change}: ${h.name_norm}`).join('; ')} (это не история самого источника).`
      : 'Истории изменений источник не показывает; наши чтения изменений не заметили.',
    ...caveats(r, { staleCount: r.trust === 'stale' ? 1 : 0 }),
  ])
}

export function dzFindField(reader, { field, value, mode, limit } = {}) {
  if (typeof field !== 'string' || typeof value !== 'string') return fail('Нужны название поля и значение.')
  const r = reader.byField({ name: field, value, ...(mode ? { mode } : {}), ...(limit ? { limit } : {}) })
  const bad = failureOf(r)
  if (bad) return bad
  if (!r.found) return reply([missText(r, `Поле «${field.slice(0, 80)}» с таким значением`), ...caveats(r)])
  return reply([
    `Найдено записей: ${r.matches.length}${r.ambiguous ? ' — НЕСКОЛЬКО заказов: перечислите их и попросите уточнить, не выбирайте сами' : ''}.${cut(r, r.matches.length)}`,
    ...r.matches.map((m) => `  ${origin(m)}: ${m.field} = ${m.value}`),
    ...caveats(r, { staleCount: r.matches.filter((m) => m.trust === 'stale').length }),
  ])
}

export function dzSearchText(reader, { text, limit } = {}) {
  if (typeof text !== 'string') return fail('Нужен текст для поиска.')
  const r = reader.text(text, limit ? { limit } : {})
  const bad = failureOf(r)
  if (bad) return bad
  if (!r.found) return reply([missText(r, 'Такой текст'), ...caveats(r)])
  return reply([
    `Найдено совпадений: ${r.matches.length}${r.ambiguous ? ' — в НЕСКОЛЬКИХ заказах: перечислите и попросите уточнить' : ''}.${cut(r, r.matches.length)}`,
    ...r.matches.map((m) => `  ${origin(m)}, поле «${m.field}»: ${m.snippet}`),
    ...caveats(r, { staleCount: r.matches.filter((m) => m.trust === 'stale').length }),
  ])
}

const ordersBlock = (r, label) => [
  `${label}: ${r.person ? `${r.person.name ?? 'имя не указано'}` : ''}`.trim(),
  ...(r.truncated ? [`  ${cut(r, r.orders.length).trim()}`] : []),
  ...(r.notes ?? []).map((n) => `  важно: ${noteRu(n)}`),
  ...(r.orders.length ? r.orders.map((o) => `  ${origin(o)}; связь: ${o.via.evidence}, достоверность ${o.via.confidence}`) : ['  других сохранённых заказов нет']),
]

/** Client's or driver's orders by an order they are on, by a phone, by a name or by a person id from an earlier answer. */
export function dzRoleOrders(reader, role, a = {}) {
  const given = ['order_id', 'phone', 'name', 'person_id'].filter((k) => a[k] !== undefined)
  if (given.length !== 1) return fail('Нужен ровно один признак: order_id, phone, name или person_id.')
  const who = ROLE_RU[role]
  if (a.order_id !== undefined) {
    if ((typeof a.order_id !== 'string' && typeof a.order_id !== 'number') || !ORDER_ID.test(String(a.order_id))) return fail('Номер заказа — число до 12 цифр.')
    const r = reader.related(String(a.order_id), role, a.limit ? { limit: a.limit } : {})
    const bad = failureOf(r)
    if (bad) return bad
    if (!r.found) return reply([missText(r, `Заказ ${a.order_id}`), ...caveats(r)])
    return reply([
      `Другие заказы (${who}) того же человека, что в заказе ${a.order_id}:${cut(r, r.related.length)}`,
      ...(r.related.length ? r.related.map((o) => `  ${origin(o)}; связь: ${o.via.evidence}, достоверность ${o.via.confidence}`) : [r.note ? `  ${noteRu(r.note)}` : `  в сохранённых других заказов этого человека нет (${who} определён по полному телефону)`]),
      ...(r.notes ?? []).map((n) => `  важно: ${noteRu(n)}`),
      ...caveats(r, { staleCount: [r.provenance, ...r.related].filter((x) => x.trust === 'stale').length }),
    ])
  }
  let personId = a.person_id
  if (a.phone !== undefined || a.name !== undefined) {
    if (a.phone !== undefined && (typeof a.phone !== 'string' || !PHONE_SHAPE.test(a.phone) || a.phone.replace(/\D/g, '').length < 10 || a.phone.replace(/\D/g, '').length > 11)) return fail('Телефон — номер целиком (10–11 цифр); последних цифр недостаточно для точного поиска.')
    if (a.name !== undefined && (typeof a.name !== 'string' || a.name.trim().length < 2 || a.name.length > 120)) return fail('Имя — от 2 до 120 символов.')
    const p = reader.people(a.phone !== undefined ? { phone: a.phone } : { name: a.name })
    const bad = failureOf(p)
    if (bad) return bad
    const same = p.found ? p.matches.filter((m) => m.role === role) : []
    if (!same.length) return reply([`Среди сохранённых нет такого (${who}).`, ...caveats(p)])
    if (same.length > 1) {
      return reply([
        `НЕОДНОЗНАЧНО: найдено несколько разных людей (${who}). Перечислите их и спросите, о ком речь; затем повторите запрос с person_id.`,
        ...same.map((m) => `  person_id ${m.personId}: ${m.name ?? 'имя не указано'}; заказов в хранилище: ${m.orders}${m.weak ? '; только по имени' : ''}${m.ambiguous ? '; телефон встречается под разными именами' : ''}`),
        ...caveats(p),
      ])
    }
    personId = same[0].personId
  }
  if (!Number.isInteger(personId) || personId < 1) return fail('person_id — целое положительное число.')
  const r = reader.ordersOfPerson(personId, a.limit ? { limit: a.limit } : {})
  const bad = failureOf(r)
  if (bad) return bad
  if (!r.found) return reply([missText(r, 'Человек с таким person_id'), ...caveats(r)])
  if (r.person.role !== role) return fail(`Этот человек записан как ${ROLE_RU[r.person.role] ?? r.person.role}, а не как ${who}.`)
  return reply([...ordersBlock(r, `Заказы (${who})`), ...caveats(r, { staleCount: r.orders.filter((o) => o.trust === 'stale').length })])
}

/** Everything stored for one full phone: who it belongs to (in which role) and their orders. */
export function dzByPhone(reader, { phone } = {}) {
  const digits = typeof phone === 'string' ? phone.replace(/\D/g, '') : ''
  if (typeof phone !== 'string' || !PHONE_SHAPE.test(phone) || digits.length < 10 || digits.length > 11) return fail('Телефон — номер целиком (10–11 цифр); последних цифр недостаточно для точного поиска.')
  const p = reader.people({ phone })
  const bad = failureOf(p)
  if (bad) return bad
  if (!p.found) return reply([missText(p, 'Такой телефон'), ...caveats(p)])
  const blocks = []
  let stale = 0
  for (const m of p.matches.slice(0, 5)) {
    const r = reader.ordersOfPerson(m.personId, { limit: 20 })
    const b = failureOf(r)
    if (b) return b
    stale += r.orders.filter((o) => o.trust === 'stale').length
    blocks.push(...ordersBlock(r, `${ROLE_RU[m.role] ?? m.role}`), ...(m.ambiguous ? ['  важно: этот телефон встречается под разными именами — не объединяйте людей'] : []))
  }
  return reply([
    `По этому телефону записано людей: ${p.matches.length}${p.ambiguous ? ' (есть неоднозначность)' : ''}.`,
    ...blocks,
    ...caveats(p, { staleCount: stale }),
  ])
}

export function dzFreshness(reader) {
  const r = reader.status()
  const bad = failureOf(r)
  if (bad) return bad
  return reply([
    ...caveats(r),
    `Правило хранилища: записи старше ${r.staleAfterHours} ч считаются устаревшими (наше правило, не сведения панели).`,
    `Записей по состояниям: ${r.records.map((x) => `${x.entity_type}/${x.state}: ${x.n}`).join('; ')}.`,
    `История изменений в источнике: ${r.capabilities.history.atSource ? 'есть' : 'не предоставляется'}; зафиксировано наших изменений: ${r.capabilities.history.changesRecordedByUs}.`,
    `Цены по тарифам в источнике: ${r.capabilities.tariffPrices.atSource ? 'есть' : 'не показаны (есть только выбранный тариф и стоимость заказа)'}.`,
  ])
}

/** Wraps a tool so that a failure of the reader is an answer, not a crash, and the log records the tool and the outcome only. */
const safely = (name, fn, log) => async (args) => {
  try {
    const out = fn(args)
    log(`[dispatcher] ${name} ${out.isError ? 'refused' : 'answered'}`)
    return out
  } catch {
    log(`[dispatcher] ${name} failed`)
    return fail('Хранилище диспетчерской не ответило. Сведений нет — не называйте их.')
  }
}

/** @param {any} reader what `openQuery` returned (see loadDispatcherReader) */
export function dispatcherStoreServer(reader, { log = () => {} } = {}) {
  const orderId = z.string().regex(ORDER_ID)
  const roleArgs = {
    order_id: orderId.optional(),
    phone: z.string().max(25).optional(),
    name: z.string().max(120).optional(),
    person_id: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }
  return createSdkMcpServer({
    name: 'jarvis_dispatcher',
    version: '1.0.0',
    instructions: RULES,
    alwaysLoad: true,
    tools: [
      tool('dz_order', 'ONE stored dispatcher order card by its exact number: every stored field with its state (confirmed / empty / not in the source / withheld / stale), client and driver (no phones), when it was read, and how complete the store is.', { id: orderId }, safely('dz_order', (a) => dzOrder(reader, a), log)),
      tool(
        'dz_find_field',
        'Orders whose NAMED field holds a value (exact, or `contains` for a part): e.g. field «Тариф», «Статус», «ФИО клиента». Several orders -> ask the owner to choose. Secret-like fields are never available.',
        { field: z.string().max(80), value: z.string().max(200), mode: z.enum(['exact', 'contains']).optional(), limit: z.number().int().min(1).max(50).optional() },
        safely('dz_find_field', (a) => dzFindField(reader, a), log),
      ),
      tool('dz_search_text', 'Full-text search over stored card fields and comments («найди по комментарию»): which orders mention the words, with a short excerpt. Withheld values are not searchable.', { text: z.string().max(200), limit: z.number().int().min(1).max(50).optional() }, safely('dz_search_text', (a) => dzSearchText(reader, a), log)),
      tool('dz_client_orders', 'Other stored orders of the same CLIENT: give exactly one of order_id (an order the client is on), phone (whole number), name, or person_id (from an earlier ambiguous answer). Linked by full phone, never by a name alone.', roleArgs, safely('dz_client_orders', (a) => dzRoleOrders(reader, 'client', a), log)),
      tool('dz_driver_orders', 'Other stored orders of the same DRIVER: give exactly one of order_id, phone (whole number), name, or person_id (from an earlier ambiguous answer).', roleArgs, safely('dz_driver_orders', (a) => dzRoleOrders(reader, 'driver', a), log)),
      tool('dz_by_phone', 'Who a WHOLE phone number belongs to in the store (client and/or driver) and their orders. Last digits are not enough. The phone is the one the owner said.', { phone: z.string().max(25) }, safely('dz_by_phone', (a) => dzByPhone(reader, a), log)),
      tool('dz_freshness', 'How fresh and complete the dispatcher store is: last successful sync, how many orders are stored, whether a full pass is confirmed, what the source does and does not offer (history, tariff prices).', {}, safely('dz_freshness', () => dzFreshness(reader), log)),
    ],
  })
}
