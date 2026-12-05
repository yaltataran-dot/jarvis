/**
 * Vse-Zakazy statistics for the model: the ten metrics the owner approved, as aggregates, over the panel's
 * orchestrator socket (yug-transfer, server/vseZakazyAnalytics.mjs, GET /vz/stats). One tool, reading only.
 *
 * What it can never do: return an order, a client, a driver, an order number or anything of the dispatcher's
 * session; touch the dispatcher's site. The panel answers aggregates only, and an answer that carries an
 * order-level field is refused here as well. Every answer carries its period (trip dates), n, when the data was
 * read, whether it is stale or incomplete and what it cannot say — and the model is told to say those.
 */

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

export const VZ_METRICS = ['total', 'by_status', 'completed', 'closed', 'deleted', 'moderation', 'tariffs', 'price', 'routes', 'dynamics']
const DAY = /^\d{4}-\d{2}-\d{2}$/
const TEXT_MAX = 6000
/** Field names of a single order: an answer with any of them is not an aggregate. */
const ORDER_LEVEL = /"(id|records|tripAt|fromAddress|toAddress|comment|clientName|phone|tel|driver|slug)"\s*:/

const WHY = {
  unavailable: 'Аналитика Vse-Zakazy недоступна: панель не запущена или её сокет не подключён. Цифр нет — не называйте их.',
  timeout: 'Панель не ответила вовремя. Цифр нет — не называйте их.',
  failed: 'Не удалось связаться с панелью. Цифр нет — не называйте их.',
  bad_answer: 'Панель ответила непонятно. Цифр нет — не называйте их.',
}
const fail = (message) => ({ isError: true, content: [{ type: 'text', text: message }] })

const fmtDate = (iso) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? String(iso) : `${d.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })} МСК`
}
const ruDay = (s) => (s ? s.split('-').reverse().join('.') : null)

/** The line the owner hears with any figure: period and basis, n, freshness, completeness. */
export function context(a) {
  const p = a.period ?? {}
  if (/очередь/.test(p.basis ?? '')) return [`Период: не применяется — ${p.basis}.`, `Учтено записей: ${a.n}.`, `Данные на ${fmtDate(a.updatedAt)}${a.stale ? ' — УСТАРЕЛИ' : ''}.`].join(' ')
  const period = p.from || p.to ? `с ${ruDay(p.from) ?? 'начала истории'} по ${ruDay(p.to) ?? 'конец истории'}` : p.dataFrom ? `вся прочитанная история (${ruDay(p.dataFrom)} — ${ruDay(p.dataTo)})` : 'вся прочитанная история'
  return [`Период: ${period}; основа: ${p.basis ?? 'дата поездки'}.`, `Учтено записей: ${a.n}.`, `Данные на ${fmtDate(a.updatedAt)}${a.stale ? ' — УСТАРЕЛИ' : ''}.`, a.complete ? 'История по разделам прочитана полностью.' : 'История НЕПОЛНАЯ.'].join(' ')
}

/**
 * The tool's work, apart from the SDK so it can be tested: checks the arguments, asks the panel, refuses anything
 * that is not an aggregate, and returns the answer with the context line and the rules for saying it.
 * @param {{ call: (method: string, path: string) => Promise<{ ok: boolean, status: number, body?: any, error?: string }> }} orch
 */
export async function vzStats(orch, { metric, from, to, top } = {}) {
  if (!VZ_METRICS.includes(metric)) return fail(`Нет такого показателя. Есть только: ${VZ_METRICS.join(', ')}. Других (цена за километр, водители, дата поступления заявок) нет: в источнике нет данных.`)
  if ((from && !DAY.test(from)) || (to && !DAY.test(to))) return fail('Период — даты в виде ГГГГ-ММ-ДД.')
  const q = new URLSearchParams({ metric })
  if (from) q.set('from', from)
  if (to) q.set('to', to)
  if (top) q.set('top', String(top))
  const r = await orch.call('GET', `/vz/stats?${q}`)
  if (!r.ok) return fail(r.error ? WHY[r.error] : `Показатель не посчитан (${r.status}): ${String(r.body?.error ?? 'без пояснения').slice(0, 300)} Цифр нет — не называйте их.`)
  const json = JSON.stringify(r.body ?? null)
  if (!r.body || typeof r.body !== 'object' || ORDER_LEVEL.test(json)) return fail('Ответ панели содержит не только сводные данные — он не передаётся. Цифр нет — не называйте их.')
  const text = `${context(r.body)}\nОграничения: ${(r.body.limitations ?? []).join(' ')}\n${JSON.stringify(r.body, null, 1)}`.slice(0, TEXT_MAX)
  return { content: [{ type: 'text', text }] }
}

/** Filters shared by the order tools; the panel validates them again (vseZakazyQuery.mjs). */
const FILTER_KEYS = ['section', 'status', 'from', 'to', 'priceMin', 'priceMax', 'tariff', 'city']
const PAGE = 50
/** Pages one sum may read: 50 × 100 covers the whole history with room; more means the answer is cut and says so. */
const SUM_PAGES = 100
const fmtRub = (n) => `${Math.round(n).toLocaleString('ru-RU')} ₽`

const queryOf = (a, extra = {}) => {
  const q = new URLSearchParams()
  for (const k of FILTER_KEYS) if (a[k] !== undefined && a[k] !== null && a[k] !== '') q.set(k, String(a[k]))
  for (const [k, v] of Object.entries(extra)) q.set(k, String(v))
  return q
}
const badDay = (a) => ((a.from && !DAY.test(a.from)) || (a.to && !DAY.test(a.to)) ? 'Период — даты в виде ГГГГ-ММ-ДД.' : null)
const panelFail = (r) => fail(r.error ? WHY[r.error] : `Панель отказала (${r.status}): ${String(r.body?.error ?? 'без пояснения').slice(0, 300)} Цифр нет — не называйте их.`)
const freshness = (b) => `Данные на ${fmtDate(b.updatedAt)}${b.stale ? ' — УСТАРЕЛИ' : ''}. ${b.complete ? 'История прочитана полностью.' : 'История НЕПОЛНАЯ.'}`

/** Fields that would be a person or an address: the record never has them; an answer that does is refused. */
const PERSON = /"(clientName|phone|tel|driver|fromAddress|toAddress|comment|email)"\s*:/

/** A person-free answer of the panel, or null: the one check all order tools share. */
const clean = (r) => (r.ok && r.body && typeof r.body === 'object' && !PERSON.test(JSON.stringify(r.body)) ? r.body : null)

/** How many orders match, by status. Counted by the panel over the saved records. */
export async function vzCount(orch, a = {}) {
  const e = badDay(a)
  if (e) return fail(e)
  const r = await orch.call('GET', `/vz/count?${queryOf(a)}`)
  if (!r.ok) return panelFail(r)
  const b = clean(r)
  if (!b) return fail('Ответ панели непонятен или содержит лишнее — он не передаётся. Цифр нет — не называйте их.')
  return { content: [{ type: 'text', text: `${freshness(b)}\nОснова дат: ${b.basis}.\n${JSON.stringify({ filter: b.filter, count: b.count, byStatus: b.byStatus })}` }] }
}

/** One order by its number, or a short list: price, status, trip date, towns. No person. */
export async function vzOrders(orch, a = {}) {
  const e = badDay(a)
  if (e) return fail(e)
  let r
  if (a.id !== undefined && a.id !== null && a.id !== '') {
    if (!/^\d{1,9}$/.test(String(a.id))) return fail('Номер заказа — число.')
    r = await orch.call('GET', `/vz/order/${encodeURIComponent(String(a.id))}`)
  } else {
    r = await orch.call('GET', `/vz/orders?${queryOf(a, { limit: Math.min(a.limit ?? 10, 20) })}`)
  }
  if (!r.ok) return panelFail(r)
  const b = clean(r)
  if (!b) return fail('Ответ панели непонятен или содержит лишнее — он не передаётся. Цифр нет — не называйте их.')
  return { content: [{ type: 'text', text: `${freshness(b)}\n${JSON.stringify(b, null, 1)}`.slice(0, TEXT_MAX) }] }
}

/**
 * The sum of order PRICES over a selection, from the saved records read page by page. Only numeric prices are
 * added; orders with no numeric price are counted apart and never become zeros. It is a sum of past order prices:
 * not turnover, not received payments, not the company's commission and not profit — the answer says so.
 */
export async function vzSum(orch, a = {}) {
  const e = badDay(a)
  if (e) return fail(e)
  let sum = 0
  let numeric = 0
  let unknown = 0
  let total = 0
  let meta = null
  let pages = 0
  for (let offset = 0; pages < SUM_PAGES; offset += PAGE, pages++) {
    const r = await orch.call('GET', `/vz/orders?${queryOf(a, { limit: PAGE, offset })}`)
    if (!r.ok) return panelFail(r)
    const b = clean(r)
    if (!b || !Array.isArray(b.orders)) return fail('Ответ панели непонятен или содержит лишнее — он не передаётся. Цифр нет — не называйте их.')
    meta = b
    total = b.total
    for (const o of b.orders) {
      if (o.priceKind === 'numeric' && Number.isFinite(o.priceRub)) {
        sum += o.priceRub
        numeric++
      } else unknown++
    }
    if (!b.truncated) break
  }
  const cut = numeric + unknown < total
  const out = {
    criteria: meta.filter,
    currency: 'RUB',
    ordersInSelection: total,
    ordersRead: numeric + unknown,
    withNumericPrice: numeric,
    withoutNumericPrice: unknown,
    sumRub: cut ? null : sum,
    ...(cut ? { partialSumRub: sum } : {}),
    note: 'Сумма цен заказов из выборки. Это не оборот, не полученные платежи, не комиссия компании и не прибыль. Заказы без числовой цены в сумму не входят.',
  }
  const head = cut ? `ВЫБОРКА ПРОЧИТАНА НЕ ВСЯ (${numeric + unknown} из ${total}): итоговой суммы нет, назовите только то, что прочитано.` : `Сумма: ${fmtRub(sum)}.`
  return { content: [{ type: 'text', text: `${head}\n${freshness(meta)}\nОснова дат: ${meta.basis}.\n${JSON.stringify(out, null, 1)}` }] }
}

// ── a free-form question over the saved records ───────────────────────────────────────────────────────────────────

export const GROUPS = ['none', 'day', 'week', 'month', 'weekday', 'status', 'tariff', 'route', 'from_city', 'to_city', 'price_band']
export const PERIODS = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_week', 'last_week', 'this_month', 'last_month', 'this_year']
export const DATE_FIELDS = ['trip', 'first_seen', 'status_changed']
const MSK_MS = 3 * 3600_000
const WEEKDAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота']
const STATUS_RU = { on_sale: 'На продаже', in_progress: 'Выполняется', completed_by_driver: 'Завершён водителем', closed: 'Закрыт', deleted: 'Удалён', moderation: 'На модерации', unknown: 'Неизвестный статус' }
const ANALYZE_MAX_PAGES = 100
const MAX_GROUPS = 100

/** A moment as the Moscow calendar day (the site works in Moscow time). */
export const mskDay = (iso) => {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : new Date(t + MSK_MS).toISOString().slice(0, 10)
}
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10)
const weekdayOf = (day) => new Date(`${day}T00:00:00Z`).getUTCDay()
const mondayOf = (day) => addDays(day, -((weekdayOf(day) + 6) % 7))
const monthStart = (day) => `${day.slice(0, 7)}-01`
const monthEnd = (day) => addDays(`${new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7), 1)).toISOString().slice(0, 7)}-01`, -1)

/** A named period as [from, to] Moscow days, relative to `today`. */
export function periodOf(name, today) {
  switch (name) {
    case 'today': return [today, today]
    case 'yesterday': return [addDays(today, -1), addDays(today, -1)]
    case 'last_7_days': return [addDays(today, -6), today]
    case 'last_30_days': return [addDays(today, -29), today]
    case 'this_week': return [mondayOf(today), today]
    case 'last_week': return [addDays(mondayOf(today), -7), addDays(mondayOf(today), -1)]
    case 'this_month': return [monthStart(today), today]
    case 'last_month': { const last = addDays(monthStart(today), -1); return [monthStart(last), last] }
    case 'this_year': return [`${today.slice(0, 4)}-01-01`, today]
    default: return null
  }
}
/** The span of the same length that ends the day before `from`. */
const previousSpan = (from, to) => {
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400_000) + 1
  return [addDays(from, -days), addDays(from, -1)]
}

const median = (xs) => {
  if (!xs.length) return null
  const a = [...xs].sort((x, y) => x - y)
  const m = a.length >> 1
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}
const BANDS = [[0, 5000, 'до 5 000 ₽'], [5000, 10000, '5 000–10 000 ₽'], [10000, 20000, '10 000–20 000 ₽'], [20000, 50000, '20 000–50 000 ₽'], [50000, Infinity, 'от 50 000 ₽']]
const routeOf = (o) => (o.fromCity || o.toCity ? `${o.fromCity ?? '?'} → ${o.toCity ?? '?'}` : 'маршрут не указан')

const keyOf = (group, o) => {
  switch (group) {
    case 'day': return o.tripAt?.slice(0, 10) ?? 'без даты'
    case 'week': return o.tripAt ? `неделя с ${mondayOf(o.tripAt.slice(0, 10))}` : 'без даты'
    case 'month': return o.tripAt?.slice(0, 7) ?? 'без даты'
    case 'weekday': return o.tripAt ? WEEKDAYS[weekdayOf(o.tripAt.slice(0, 10))] : 'без даты'
    case 'status': return STATUS_RU[o.statusNorm] ?? o.statusRaw ?? 'без статуса'
    case 'tariff': return o.tariff || 'без тарифа'
    case 'route': return routeOf(o)
    case 'from_city': return o.fromCity || 'не указан'
    case 'to_city': return o.toCity || 'не указан'
    case 'price_band': return o.priceKind === 'numeric' && Number.isFinite(o.priceRub) ? BANDS.find(([a, b]) => o.priceRub >= a && o.priceRub < b)[2] : 'цена не указана'
    default: return 'всего'
  }
}

/** Totals of a set of records. Only numeric prices are added; the others are counted apart, never as zeros. */
export function measure(list) {
  const prices = list.filter((o) => o.priceKind === 'numeric' && Number.isFinite(o.priceRub))
  const sum = prices.reduce((t, o) => t + o.priceRub, 0)
  return {
    count: list.length,
    withNumericPrice: prices.length,
    withoutNumericPrice: list.length - prices.length,
    sumRub: prices.length ? sum : null,
    avgRub: prices.length ? Math.round(sum / prices.length) : null,
    medianRub: median(prices.map((o) => o.priceRub)),
    minRub: prices.length ? Math.min(...prices.map((o) => o.priceRub)) : null,
    maxRub: prices.length ? Math.max(...prices.map((o) => o.priceRub)) : null,
  }
}

/**
 * The calculation, apart from the transport so it can be tested: filters the records by a date of the chosen kind,
 * groups and measures them, compares two periods and lists the top orders. Pure.
 * @param {any[]} records  The panel's minimal records (no person).
 */
export function analyze(records, spec, { today }) {
  const dateField = spec.dateField ?? 'trip'
  const dayOf = (o) => (dateField === 'first_seen' ? mskDay(o.firstSeenAt) : dateField === 'status_changed' ? mskDay(o.statusChangedAt) : (o.tripAt?.slice(0, 10) ?? null))
  const inSpan = ([from, to]) => records.filter((o) => {
    const d = dayOf(o)
    return d !== null && (!from || d >= from) && (!to || d <= to)
  })
  const span = [spec.from ?? null, spec.to ?? null]
  const base = span[0] || span[1] ? inSpan(span) : records.filter((o) => dayOf(o) !== null || dateField === 'trip')
  const noDate = records.length - records.filter((o) => dayOf(o) !== null).length
  const group = spec.groupBy ?? 'none'
  const out = { dateField, period: { from: span[0], to: span[1] }, noDateCount: noDate, totals: measure(base) }

  const buckets = new Map()
  for (const o of base) {
    const k = keyOf(group, o)
    if (!buckets.has(k)) buckets.set(k, [])
    buckets.get(k).push(o)
  }
  let groups = [...buckets].map(([key, list]) => ({ key, ...measure(list) }))
  const timeLike = ['day', 'week', 'month']
  const order = spec.orderBy ?? (timeLike.includes(group) ? 'key' : 'count')
  groups.sort((a, b) => (order === 'key' ? String(a.key).localeCompare(String(b.key)) : order === 'sum' ? (b.sumRub ?? -1) - (a.sumRub ?? -1) : b.count - a.count))
  if (spec.ascending) groups.reverse()
  const limit = Math.min(Math.max(spec.limit ?? 20, 1), MAX_GROUPS)
  out.groupBy = group
  out.groupsTotal = groups.length
  out.groups = groups.slice(0, limit)
  out.groupsCut = groups.length > limit

  if (spec.compare) {
    const other = inSpan(spec.compare)
    const m = measure(other)
    const pct = (a, b) => (b ? Math.round(((a - b) / b) * 1000) / 10 : null)
    out.compare = {
      period: { from: spec.compare[0], to: spec.compare[1] },
      totals: m,
      delta: { count: out.totals.count - m.count, countPct: pct(out.totals.count, m.count), sumRub: (out.totals.sumRub ?? 0) - (m.sumRub ?? 0), sumPct: pct(out.totals.sumRub ?? 0, m.sumRub ?? 0) },
    }
  }
  if (spec.topOrders) {
    const priced = base.filter((o) => o.priceKind === 'numeric')
    const sorted = spec.sort === 'price_asc' ? priced.sort((a, b) => a.priceRub - b.priceRub) : spec.sort === 'trip_date' ? [...base].sort((a, b) => String(a.tripAt).localeCompare(String(b.tripAt))) : priced.sort((a, b) => b.priceRub - a.priceRub)
    out.top = sorted.slice(0, Math.min(spec.topOrders, 20)).map((o) => ({ id: o.id, status: STATUS_RU[o.statusNorm] ?? o.statusRaw, tripAt: o.tripAt, tariff: o.tariff, priceRub: o.priceKind === 'numeric' ? o.priceRub : null, route: routeOf(o) }))
  }
  return out
}

const SERVER_FILTERS = ['section', 'status', 'tariff', 'city', 'priceMin', 'priceMax']

/**
 * Any question of counts, sums, shares, rankings, trends or comparisons over the saved orders. It reads all matching
 * records page by page (about a second for the whole history), then calculates here. Says how many it read of how many.
 */
export async function vzAnalyze(orch, a = {}, { now = () => new Date() } = {}) {
  const today = mskDay(now().toISOString())
  let from = a.from ?? null
  let to = a.to ?? null
  if (a.period) {
    if (from || to) return fail('Задайте период либо словом (period), либо датами (from/to), не обоими.')
    ;[from, to] = periodOf(a.period, today)
  }
  if ((from && !DAY.test(from)) || (to && !DAY.test(to)) || (a.compareFrom && !DAY.test(a.compareFrom)) || (a.compareTo && !DAY.test(a.compareTo))) return fail('Период — даты в виде ГГГГ-ММ-ДД.')
  if (from && to && from > to) return fail('Начало периода позже конца.')
  let compare = null
  if (a.compareWith === 'previous') {
    if (!from || !to) return fail('Чтобы сравнить с предыдущим периодом, нужен период с началом и концом.')
    compare = previousSpan(from, to)
  } else if (a.compareFrom || a.compareTo) {
    if (!a.compareFrom || !a.compareTo || a.compareFrom > a.compareTo) return fail('Второй период — обе даты, начало не позже конца.')
    compare = [a.compareFrom, a.compareTo]
  }
  const q = new URLSearchParams()
  for (const k of SERVER_FILTERS) if (a[k] !== undefined && a[k] !== null && a[k] !== '') q.set(k, String(a[k]))

  const records = []
  let meta = null
  let pages = 0
  for (let offset = 0; pages < ANALYZE_MAX_PAGES; offset += PAGE, pages++) {
    const p = new URLSearchParams(q)
    p.set('limit', String(PAGE))
    p.set('offset', String(offset))
    const r = await orch.call('GET', `/vz/orders?${p}`)
    if (!r.ok) return panelFail(r)
    const b = clean(r)
    if (!b || !Array.isArray(b.orders)) return fail('Ответ панели непонятен или содержит лишнее — он не передаётся. Цифр нет — не называйте их.')
    meta = b
    records.push(...b.orders)
    if (!b.truncated) break
  }
  const complete = records.length >= meta.total
  const result = analyze(records, { ...a, from, to, compare }, { today })
  const out = {
    todayMsk: today,
    basis: a.dateField && a.dateField !== 'trip' ? (a.dateField === 'first_seen' ? 'дата первого появления в синхронизации (НЕ дата создания заказа)' : 'дата последней смены статуса (есть у единичных заказов)') : meta.basis,
    serverFilter: Object.fromEntries(q),
    read: { ordersRead: records.length, ordersMatchingServerFilter: meta.total, complete },
    ...result,
    freshness: { updatedAt: meta.updatedAt, stale: meta.stale, historyComplete: meta.complete },
    limitations: [
      'Сумма — сумма ЦЕН заказов (числовые цены), не оборот, не платежи, не прибыль. Заказы без числовой цены посчитаны отдельно и в суммы не входят.',
      'Доход и комиссия компании не считаются: владелец ещё не подтвердил, что процент в карточке — комиссия компании (docs/vz-finance-open-questions.md). Процент заказа можно назвать только как «процент в карточке».',
      'В источнике нет даты создания заказа, даты взятия водителем, клиентов, телефонов, водителей, способа оплаты и финансов кабинета.',
      ...(a.dateField === 'first_seen' ? ['«Первое появление» отсчитывается с начала синхронизации (27.10.2026) и не означает, что заказ создан в этот день.'] : []),
      ...(complete ? [] : [`Прочитано ${records.length} из ${meta.total}: итоги неполные.`]),
    ],
  }
  return { content: [{ type: 'text', text: `${freshness(meta)}\n${JSON.stringify(out, null, 1)}`.slice(0, 14000) }] }
}

/** The state of the data itself: how fresh, how complete, what the sync is doing. */
export async function vzMeta(orch) {
  const r = await orch.call('GET', '/vz/meta')
  if (!r.ok) return panelFail(r)
  const b = clean(r)
  if (!b) return fail('Ответ панели непонятен — он не передаётся.')
  return { content: [{ type: 'text', text: `Состояние данных диспетчерской на ${fmtDate(b.updatedAt)}:\n${JSON.stringify(b, null, 1)}` }] }
}

// ── what the source holds and what it does not ────────────────────────────────────────────────────────────────────

/**
 * Categories a dispatcher may ask about: the record fields that would answer them, and, when there are none, why and
 * what it would take. `available` is decided from the fields a live record really carries — so when the panel one day
 * adds a field, the answer follows without a change here. The reasons are the facts of the panel's sync (list pages
 * only, minimal records, nothing personal kept); the plan is VZ_ACCESS_PLAN.md.
 */
export const SOURCE_MAP = [
  { category: 'order', title: 'Номер, статус, дата поездки, тариф, цена, процент в карточке, города маршрута', fields: ['id', 'statusNorm', 'tripAt', 'tariff', 'priceRub', 'commissionPct', 'fromCity', 'toCity'] },
  { category: 'driver', title: 'Водитель заказа и его заказы', fields: ['driver', 'driverName', 'driverId'], why: 'На странице списка водителя нет; страницы заказа синхронизация не читает.', needs: 'Чтение страницы заказа (изменение yug-transfer) и решение владельца о хранении имени водителя.' },
  { category: 'client', title: 'Клиент и история его заказов', fields: ['clientName', 'clientId', 'client'], why: 'Клиента на карточке списка нет; имена и телефоны, если встречаются, отбрасываются при чтении и нигде не хранятся.', needs: 'Решение владельца о хранении персональных данных и чтение страницы заказа (изменение yug-transfer).' },
  { category: 'phone', title: 'Контактный телефон', fields: ['phone', 'clientPhone'], why: 'Телефоны отбрасываются при чтении страниц и не хранятся — по решению владельца.', needs: 'Отдельное разрешение владельца на хранение и выдачу телефонов (лучше с маскированием).' },
  { category: 'created', title: 'Дата создания заказа', fields: ['createdAt', 'postedAt', 'publishedAt'], why: 'Даты создания в источнике нет: firstSeenAt — это момент первого появления в синхронизации (с 27.10.2026).', needs: 'Проверить, есть ли дата на странице заказа или в «времени» карточки (изменение yug-transfer).' },
  { category: 'taken', title: 'Когда заказ взял водитель', fields: ['takenAt', 'acceptedAt', 'assignedAt'], why: 'Событий смены статуса в источнике нет; statusChangedAt заполнено у единичных заказов, появившихся после начала синхронизации.', needs: 'Накопление истории статусов (уже идёт с 27.10) или чтение страницы заказа.' },
  { category: 'payment', title: 'Способ оплаты и факт оплаты', fields: ['paymentMethod', 'payment'], why: 'Оплаты в источнике нет; «Завершён» не считается доказательством оплаты (вопрос 5 владельцу).', needs: 'Ответы владельца в docs/vz-finance-open-questions.md и источник правды об оплате.' },
  { category: 'comment', title: 'Комментарий и адреса заказа', fields: ['comment', 'fromAddress', 'toAddress'], why: 'Комментарий и точные адреса читаются со страниц и сразу отбрасываются — в них бывают имена и телефоны.', needs: 'Решение владельца и фильтр персональных данных.' },
  { category: 'finance', title: 'Баланс кабинета, средства в ожидании, бонусы', fields: ['accountBalance', 'pendingRub', 'bonusRub'], why: 'Страницы кабинета (/account/) синхронизация не читает: допускаются только списки заказов.', needs: 'Добавить в yug-transfer чтение страницы кабинета одним запросом в 15 минут и согласовать, что означает каждая цифра.' },
  { category: 'notifications', title: 'Уведомления кабинета', fields: ['notifications'], why: 'Раздел «Уведомления» не читается (по проверке подключения в нём 35 новых — это единственное, что известно).', needs: 'Чтение раздела в yug-transfer и решение, какие тексты можно выдавать.' },
  { category: 'income', title: 'Оборот, доход и прибыль компании', fields: ['revenueRub', 'profitRub'], why: 'Владелец не подтвердил правила (какой статус, какая дата, что значит процент; docs/vz-finance-open-questions.md). Прибыли нет без расходов.', needs: 'Ответы владельца на вопросы 1–8.' },
]

/** The map, with `available` taken from a live record: which of these questions the data can answer now. */
export async function vzSources(orch) {
  const [rec, meta] = await Promise.all([orch.call('GET', '/vz/orders?limit=1'), orch.call('GET', '/vz/meta')])
  if (!rec.ok) return panelFail(rec)
  const b = clean(rec)
  if (!b || !Array.isArray(b.orders)) return fail('Ответ панели непонятен — он не передаётся.')
  const have = new Set(b.orders.flatMap((o) => Object.keys(o)))
  // The panel's routes for page details and the cabinet: missing (not built), off (built, switched off) or on.
  const probe = async (path) => {
    const r = await orch.call('GET', path, undefined, { probe: true })
    if (r.error) return 'unknown'
    if (r.status === 404 && !r.body?.kind) return 'missing'
    return r.body?.enabled === true ? 'on' : r.body?.enabled === false ? 'off' : 'unknown'
  }
  const [detailState, accountState] = await Promise.all([probe('/vz/order/1/detail'), probe('/vz/account')])
  // What an order page really gives (checked 2026-10-28): no phone (never passed on), no creation or taking date.
  const viaDetail = { driver: 'driverName', client: 'clientName', payment: 'paymentMethod' }
  const categories = SOURCE_MAP.map((c) => {
    const present = c.fields.filter((f) => have.has(f))
    if (present.length) return { category: c.category, available: true, title: c.title, fields: present }
    const state = viaDetail[c.category] ? detailState : c.category === 'finance' ? accountState : null
    if (state === 'on') return { category: c.category, available: true, title: c.title, fields: [viaDetail[c.category] ?? 'balanceRub/pendingRub/bonusRub'], via: viaDetail[c.category] ? 'vz_detail / vz_find' : 'vz_account', note: 'Только то, что прочитано панелью; заказ, которого нет в хранилище, ответит «не прочитан».' }
    if (state === 'off') return { category: c.category, available: false, title: c.title, why: 'Чтение подготовлено на панели, но выключено владельцем.', needs: 'Включение флага интеграции владельцем.' }
    return { category: c.category, available: false, title: c.title, why: c.why, needs: c.needs }
  })
  const m = meta.ok && meta.body && typeof meta.body === 'object' ? meta.body : null
  const out = { source: 'Vse-Zakazy, страницы списков заказов (только чтение)', recordFields: [...have].sort(), ...(m ? { freshness: { updatedAt: m.updatedAt, stale: m.stale, historyComplete: m.complete } } : {}), categories }
  return { content: [{ type: 'text', text: JSON.stringify(out, null, 1).slice(0, TEXT_MAX) }] }
}

// ── details of an order page and the cabinet's figures (read through the panel, off until the panel turns them on) ──

/** What an answer about a person may carry. Anything else — a phone key, a whole number, an address, a comment — is refused. */
const PEOPLE_RECORD = new Set(['orderId', 'driverName', 'clientName', 'phone', 'createdAt', 'takenAt', 'paymentMethod', 'fetchedAt'])
const PEOPLE_ENVELOPE = new Set(['enabled', 'at', 'record', 'records', 'total', 'returned', 'truncated'])
const ACCOUNT_FIELDS = new Set(['balanceRub', 'pendingRub', 'bonusRub', 'fetchedAt', 'ageMinutes', 'stale'])

const OFF_MESSAGE = 'Чтение этого раздела на панели подготовлено, но выключено владельцем. Сведений нет — не называйте их и не предполагайте.'
const MISSING_MESSAGE = 'Панель пока не умеет отдавать эти сведения: чтение этого раздела ещё не подключено. Сведений нет — не называйте их и не предполагайте.'

/** Is the body made only of the allowed keys, record by record? */
function onlyAllowed(body, record, envelope) {
  if (!body || typeof body !== 'object') return false
  for (const k of Object.keys(body)) if (!envelope.has(k)) return false
  const recs = [body.record, ...(Array.isArray(body.records) ? body.records : [])].filter((x) => x !== undefined)
  return recs.every((r) => r && typeof r === 'object' && Object.keys(r).every((k) => record.has(k)))
}

/** The answer of a panel route that may not exist, may be off, or may have nothing stored: one reading of all of them. */
function routeState(r) {
  if (r.error) return { fail: panelFail(r) }
  if (r.status === 404 && !r.body?.kind) return { fail: fail(MISSING_MESSAGE) }
  if (r.body?.enabled === false) return { fail: fail(OFF_MESSAGE) }
  if (!r.ok) return { fail: fail(`${String(r.body?.error ?? 'Панель отказала.').slice(0, 300)} Сведений нет — не называйте их.`) }
  return { body: r.body }
}

/** Whatever the source, no phone goes to the model — not even its last four digits: the answer would be kept with the
 * conversation (vzPrivacy.mjs). The key stays, as null, so the answer keeps its shape. */
const withoutPhones = (body) => ({
  ...body,
  ...(body.record ? { record: { ...body.record, phone: null } } : {}),
  ...(Array.isArray(body.records) ? { records: body.records.map((r) => ({ ...r, phone: null })) } : {}),
})

const PEOPLE_RULES = 'Личные данные из карточек: называй только то, что нужно для ответа; телефона в ответах нет — не называй его и его части; не пересказывай лишнего и не повторяй без просьбы. Скажи, когда карточка прочитана (fetchedAt). Не сохраняй это в память как факт.'

/** One order's page details: driver, client, the phone's last four digits, dates created/taken, payment method. */
export async function vzDetail(orch, { id } = {}) {
  if (!/^\d{1,9}$/.test(String(id ?? ''))) return fail('Номер заказа — число.')
  const st = routeState(await orch.call('GET', `/vz/order/${encodeURIComponent(String(id))}/detail`))
  if (st.fail) return st.fail
  if (!onlyAllowed(st.body, PEOPLE_RECORD, PEOPLE_ENVELOPE)) return fail('Ответ панели содержит лишние поля — он не передаётся. Сведений нет — не называйте их.')
  return { content: [{ type: 'text', text: `${PEOPLE_RULES}\n${JSON.stringify(withoutPhones(st.body), null, 1)}`.slice(0, TEXT_MAX) }] }
}

/** Orders found by driver, client, phone (last four digits or the whole number) or payment method. */
export async function vzFind(orch, a = {}) {
  const q = new URLSearchParams()
  for (const k of ['driver', 'client', 'payment']) if (a[k]) q.set(k, String(a[k]).slice(0, 80))
  if (a.phone) {
    const digits = String(a.phone).replace(/\D/g, '')
    if (digits.length !== 4 && digits.length < 10) return fail('Телефон — последние четыре цифры или номер целиком.')
    q.set('phone', digits)
  }
  if (a.limit) q.set('limit', String(Math.min(Math.max(Math.trunc(a.limit), 1), 20)))
  if (![...q.keys()].some((k) => k !== 'limit')) return fail('Для поиска нужно хотя бы одно условие: водитель, клиент, телефон или способ оплаты.')
  const st = routeState(await orch.call('GET', `/vz/details?${q}`))
  if (st.fail) return st.fail
  if (!onlyAllowed(st.body, PEOPLE_RECORD, PEOPLE_ENVELOPE)) return fail('Ответ панели содержит лишние поля — он не передаётся. Сведений нет — не называйте их.')
  return { content: [{ type: 'text', text: `${PEOPLE_RULES}\nНайдено карточек: ${st.body.total}. Это только прочитанные карточки, не все заказы.\n${JSON.stringify(withoutPhones(st.body), null, 1)}`.slice(0, TEXT_MAX) }] }
}

/** The cabinet's balance, the money pending and the bonuses — three separate figures, with the time they were read. */
export async function vzAccount(orch) {
  const st = routeState(await orch.call('GET', '/vz/account'))
  if (st.fail) return st.fail
  const acc = st.body?.account
  if (!acc || typeof acc !== 'object' || Object.keys(acc).some((k) => !ACCOUNT_FIELDS.has(k))) return fail('Ответ панели непонятен — он не передаётся. Цифр нет — не называйте их.')
  const text = [
    `Показатели кабинета на ${fmtDate(acc.fetchedAt)}${acc.stale ? ' — УСТАРЕЛИ' : ''} (прочитаны ${acc.ageMinutes} мин назад).`,
    'Три разные величины: баланс, средства в ожидании, бонусы. Их нельзя складывать между собой, с суммой цен заказов, с доходом или прибылью. Не сохранять в память: числа меняются.',
    JSON.stringify(acc, null, 1),
  ].join('\n')
  return { content: [{ type: 'text', text }] }
}

const RULES =
  'Statistics of the «Юг-Трансфер» dispatcher (Vse-Zakazy), read-only. Every figure you say must come from a vz_* tool answer of this turn — never from memory or from an earlier turn. ' +
  'Questions about orders are answered by calling a tool, not by explaining what you can do: how many orders → vz_count; the price/status/date of one order, or a short list → vz_orders; the total of prices over a selection → vz_sum. ' +
  'ANY other question of counts, sums, shares, rankings, trends, comparisons of periods or lists of orders → vz_analyze (group_by day/week/month/weekday/status/tariff/route/from_city/to_city/price_band; period words or from/to; compare_with "previous" or a second period; top_orders). Call it more than once for a question with several parts, and read the answer before the next call. ' +
  'Statuses are the site\'s own: «На продаже» = published and waiting for a driver; «Выполняется» = taken by a driver, in progress; «Завершён» = done; «Закрыт» = publication expired or withdrawn (the reason is not in the data — never call it «отменён»); «Удалён». «На модерации» is the queue of client-site requests: vz_stats moderation, current only. ' +
  'The data has NO order creation date, no date a driver took it, no clients, phones, drivers, payment method or account finances (the panel reads list pages only, by design). Ask for any of those → say exactly that it is not in the source, give no guess, and offer what the data does hold. An order number not found means it is not in the saved lists. ' +
  'Dates are Moscow time; the tool answers with todayMsk. «Сегодня», «вчера», «за неделю» → the period words, not dates you work out. A follow-up («а в сентябре?», «только завершённые») keeps the earlier filters unless the owner changes them. Say how many orders were read of how many and, for «первое появление», that it is not a creation date. ' +
  'For a question about a driver, a client, a phone, when an order was created or taken, a payment method, the cabinet balance, pending money, bonuses, notifications or income/profit: call vz_sources, say in a sentence why the source has it not and what would be needed — from its answer, never a guess — and offer what the data does hold. Never turn one order\'s data or a money figure into a lasting fact of memory. ' +
  'Who the driver or client of an order is, their phone tail, when it was created or taken, the payment method → vz_detail (one order) or vz_find (orders of a driver / client / phone / payment); the cabinet balance, money pending, bonuses → vz_account. If they answer that the section is off or not connected, say exactly that and nothing more. Combine with vz_orders for the order\'s price and route. Say when the data was read; never keep these in memory as facts. ' +
  'vz_meta tells how fresh and complete the data is and what the sync is doing. ' +
  'State the selection (status, period, tariff, city) and the currency (₽) with every sum. Orders without a numeric price are named separately, never added as zeros. A sum of order prices is NOT turnover, received payments, commission or profit — never call it so, and give no profit without confirmed costs and receipts. ' +
  'With any figure ALWAYS say, briefly: the period (and that dates are TRIP dates — never call it «поступило заявок»: the source has no creation date), how many records it counts (n), when the data was read (updatedAt), and whether the history is complete (complete: true → «история прочитана полностью»; false → «история неполная»). ' +
  'For prices also say how many orders had no numeric price and were left out (they are not zeros), and that these are past order prices, not current tariffs. ' +
  'When the answer has sync: «complete» means the whole history was checked by the full pass at sync.lastFullAt; if sync.lastQuickAt is later, say the figures were updated by a quick check then and the full check was at lastFullAt — never that the whole history was checked just now. If sync.state is not idle/running or the answer is stale, warn and give the time of the last successful update. ' +
  'If the answer is stale or incomplete, or carries limitations, say them plainly. If a metric cannot be computed (an error, or a question about price per km, drivers, clients or when orders came in), say why and give no number. ' +
  '«Завершён» = done by a driver; «Закрыт» = publication expired or withdrawn (the reason is not known — do not guess it); «Удалённые» and «Сторонние» are separate sections: never add them to «Все заказы». ' +
  'For prices give the median next to the mean; when the answer says the mean is skewed, say so. Prices are past orders, not current tariffs. Never invent a period the owner did not ask for; for «этот год» use the current calendar year in YYYY-MM-DD.'

const orderFilters = (day) => ({
  section: z.enum(['all', 'deleted', 'outside']).optional(),
  status: z.string().max(40).optional(),
  from: day.optional(),
  to: day.optional(),
  priceMin: z.number().min(0).optional(),
  priceMax: z.number().min(0).optional(),
  tariff: z.string().max(40).optional(),
  city: z.string().max(60).optional(),
})

/** @param {{ call: (method: string, path: string) => Promise<any> }} orch */
export function vseZakazyServer(orch) {
  const day = z.string().regex(DAY)
  return createSdkMcpServer({
    name: 'jarvis_vse_zakazy',
    version: '1.0.0',
    instructions: RULES,
    alwaysLoad: true,
    tools: [
      tool(
        'vz_stats',
        'One approved Vse-Zakazy metric (aggregates only): total — orders in «Все заказы»; by_status; completed — done by drivers; closed; deleted — the «Удалённые» section; moderation — client-site requests waiting for moderation (current queue); tariffs; price — mean and median, ₽; routes — popular routes by town; dynamics — by trip month. Optional period from/to (YYYY-MM-DD, by TRIP date), top for routes.',
        { metric: z.enum(VZ_METRICS), from: day.optional(), to: day.optional(), top: z.number().int().min(1).max(30).optional() },
        async (args) => vzStats(orch, args),
      ),
      tool(
        'vz_analyze',
        'Any counts/sums/averages/rankings/trends over Vse-Zakazy orders. period (today|yesterday|last_7_days|last_30_days|this_week|last_week|this_month|last_month|this_year) or from/to (Moscow days, by date_field: trip date by default). group_by (day|week|month|weekday|status|tariff|route|from_city|to_city|price_band) with order_by count|sum|key, limit, ascending. compare_with "previous" or compare_from/compare_to for two periods with the difference. top_orders N with sort price_desc|price_asc|trip_date for the biggest/cheapest/next orders. Filters: section, status, tariff, city, priceMin/priceMax. Returns the totals, groups, how many records were read, freshness and limitations.',
        {
          ...orderFilters(day),
          period: z.enum(PERIODS).optional(),
          date_field: z.enum(DATE_FIELDS).optional(),
          group_by: z.enum(GROUPS).optional(),
          order_by: z.enum(['count', 'sum', 'key']).optional(),
          limit: z.number().int().min(1).max(MAX_GROUPS).optional(),
          ascending: z.boolean().optional(),
          compare_with: z.literal('previous').optional(),
          compare_from: day.optional(),
          compare_to: day.optional(),
          top_orders: z.number().int().min(1).max(20).optional(),
          sort: z.enum(['price_desc', 'price_asc', 'trip_date']).optional(),
        },
        async (args) =>
          vzAnalyze(orch, {
            ...args,
            dateField: args.date_field === 'trip' ? undefined : args.date_field,
            groupBy: args.group_by,
            orderBy: args.order_by,
            compareWith: args.compare_with,
            compareFrom: args.compare_from,
            compareTo: args.compare_to,
            topOrders: args.top_orders,
          }),
      ),
      tool('vz_sources', 'What the Vse-Zakazy data holds and what it does not (drivers, clients, phones, created/taken dates, payment, cabinet balance, notifications, income): per category — available now (with fields) or not, why, and what it would take.', {}, async () => vzSources(orch)),
      tool('vz_detail', 'Details of ONE Vse-Zakazy order page, as the panel has read them: driver, client, payment method (no phone; created/taken are null when the page does not show them). May say the section is off or the order is not read yet.', { id: z.string().regex(/^\d{1,9}$/) }, async (args) => vzDetail(orch, args)),
      tool(
        'vz_find',
        'Orders found by driver name, client name, phone (last four digits or the whole number) or payment method, among the pages the panel has read. Up to 20; each has its order number — ask vz_orders for price and route.',
        { driver: z.string().max(80).optional(), client: z.string().max(80).optional(), phone: z.string().max(30).optional(), payment: z.string().max(60).optional(), limit: z.number().int().min(1).max(20).optional() },
        async (args) => vzFind(orch, args),
      ),
      tool('vz_account', 'The cabinet\'s balance, money pending and bonuses — three separate figures with the time they were read. May say the section is off.', {}, async () => vzAccount(orch)),
      tool('vz_meta', 'How fresh and complete the Vse-Zakazy data is: last update, last full check, sync state, records per section.', {}, async () => vzMeta(orch)),
      tool(
        'vz_count',
        'How many Vse-Zakazy orders match a selection, with the split by status. Filters (all optional): section all|deleted|outside, status, from/to (trip date YYYY-MM-DD), priceMin/priceMax (₽), tariff, city.',
        { ...orderFilters(day) },
        async (args) => vzCount(orch, args),
      ),
      tool(
        'vz_orders',
        'One Vse-Zakazy order by number (id), or up to 20 orders of a selection: status, trip date, tariff, price in ₽ (priceKind says whether it is numeric), commission %, towns. No client, phone or address exists in the data. Same filters as vz_count.',
        { id: z.string().regex(/^\d{1,9}$/).optional(), limit: z.number().int().min(1).max(20).optional(), ...orderFilters(day) },
        async (args) => vzOrders(orch, args),
      ),
      tool(
        'vz_sum',
        'The sum of order PRICES (₽) over a selection, with how many orders have no numeric price (left out, not zeros). Not turnover, not payments received, not commission, not profit. Same filters as vz_count.',
        { ...orderFilters(day) },
        async (args) => vzSum(orch, args),
      ),
    ],
  })
}
