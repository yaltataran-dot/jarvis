/**
 * The REAL markup of the Vse-Zakazy order page and cabinet (seen 2026-10-28 through structure.mjs — tags, classes and
 * labels only) → the fields JARVIS may use. Pure functions, no I/O, NOT wired to orchAdapter or the bridge yet.
 *
 * The prepared parsers in lib/ (copies that must stay byte-identical) look for `…_name/…_val`, <dt>/<dd> and <th>/<td>;
 * the theme writes neither, so they find nothing on the real pages. What the theme writes:
 *
 *   order page  div.product__info_content.active  — the «Информация» tab (the «Редактировать заказ» tab is the next
 *               div.product__info_content and is never read: it is the edit form)
 *                 div.page__subtitle.product__col_name «Общая информация» | «Информация о клиенте» | «Информация о водителе» | «Другое»
 *                 div.product__col_el > p.product__col_title + p.product__col_text
 *               div.product__status > p «Статус:» + span
 *   cabinet     div.sidebar__header_balance table: tr > td «Баланс:» + td amount, «В ожидании:», «Бонусов»
 *               div.user__balance_info: p «Баланс:» + p > span amount (a second copy of the balance, used as a check)
 *
 * A field is taken only from its own section and label; a label that is there twice with different values, a section
 * that is missing, or an order number that is not the one asked for gives null — never a guess. The same data rule as
 * lib/vseZakazyDetailParse: addresses, comments, utm tags, the source link, the car's plate, the Telegram account and
 * whole phone numbers are not extracted (only the client's last four digits and, with a key, a hash of the number).
 */

import { dateOf, phoneDigits } from './lib/vseZakazyDetailParse.mjs'
import { amountOf } from './lib/vseZakazyAccountParse.mjs'

const decode = (s) =>
  String(s)
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&laquo;/g, '«')
    .replace(/&raquo;/g, '»')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&#8381;/g, '₽')
    .replace(/&amp;/g, '&')
const text = (html) => decode(String(html ?? '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
const key = (s) => text(s).toLowerCase().replace(/ё/g, 'е').replace(/[:：]+$/u, '').trim()
const cls = (name) => `class\\s*=\\s*["'][^"']*\\b${name}\\b[^"']*["']`

/** Which (section, label) is which field. Nothing else is read. */
export const CARD_FIELDS = Object.freeze({
  'общая информация': { тариф: 'tariff', дата: 'tripAt', 'стоимость заказа': 'price', 'коммисия диспетчера': 'commission', 'комиссия диспетчера': 'commission', 'способ оплаты': 'paymentMethod' },
  'информация о клиенте': { 'номер телефона': 'clientPhone', 'фио клиента': 'clientName', 'количество человек': 'passengers', 'количество багажа': 'bags' },
  'информация о водителе': { фио: 'driverName', 'марка авто': 'carMake', 'модель авто': 'carModel', 'цвет авто': 'carColor' },
  другое: { 'номер заказа': 'orderNumber' },
})

export const CARD_OUT = Object.freeze(['orderId', 'status', 'tariff', 'tripAt', 'priceKopecks', 'commissionPct', 'paymentMethod', 'clientName', 'clientPhoneLast4', 'clientPhoneKey', 'passengers', 'bags', 'driverName', 'carMake', 'carModel', 'carColor'])

/** The «Информация» tab only: from div.product__info_content.active to the next div.product__info_content (the edit form). */
function infoTab(html) {
  const h = String(html ?? '')
  const start = new RegExp(`<div\\b[^>]*class\\s*=\\s*["'](?=[^"']*\\bproduct__info_content\\b)(?=[^"']*\\bactive\\b)[^"']*["'][^>]*>`, 'i').exec(h)
  if (!start) return null
  const rest = h.slice(start.index + start[0].length)
  const next = new RegExp(`<div\\b[^>]*${cls('product__info_content')}`, 'i').exec(rest)
  return next ? rest.slice(0, next.index) : rest
}

/** [section, label, value] of the tab, in page order. */
export function cardTriples(html) {
  const tab = infoTab(html)
  if (tab === null) return null
  const out = []
  const heads = [...tab.matchAll(new RegExp(`<div\\b[^>]*${cls('page__subtitle')}[^>]*>([\\s\\S]*?)<\\/div>`, 'gi'))]
  heads.forEach((m, i) => {
    const body = tab.slice(m.index + m[0].length, i + 1 < heads.length ? heads[i + 1].index : tab.length)
    for (const p of body.matchAll(new RegExp(`<p\\b[^>]*${cls('product__col_title')}[^>]*>([\\s\\S]*?)<\\/p>\\s*<p\\b[^>]*${cls('product__col_text')}[^>]*>([\\s\\S]*?)<\\/p>`, 'gi')))
      out.push([key(m[1]), key(p[1]), text(p[2])])
  })
  return out
}

const ABSENT = new Set(['', '-', '—', '–', 'нет', 'не указан', 'не указана', 'не указано', 'неизвестно'])
const word = (v, max = 40) => (v && !ABSENT.has(v.toLowerCase()) && v.length <= max && !/@|\d{5,}/.test(v) ? v : null)
const nameOf = (v) => word(v, 80)
const count = (v) => (/^\d{1,2}$/.test(v ?? '') ? Number(v) : null)
const percentOf = (v) => {
  const m = /^(\d{1,3}(?:[.,]\d{1,2})?)\s*%$/.exec(v ?? '')
  const n = m ? Number(m[1].replace(',', '.')) : NaN
  return n >= 0 && n <= 100 ? n : null
}

/**
 * @param {string} html
 * @param {{ orderId?: string|null, hash?: (ten: string) => string }} [o]
 * @returns {null | Record<string, any> & { found: string[], ambiguous: string[] }}  null when the page is not an order
 *   page of the theme or its number is missing or is not `orderId`.
 */
export function parseCard(html, { orderId = null, hash = null } = {}) {
  const triples = cardTriples(html)
  if (!triples) return null
  const seen = new Map()
  const ambiguous = new Set()
  for (const [section, label, value] of triples) {
    const field = CARD_FIELDS[section]?.[label]
    if (!field) continue
    if (seen.has(field) && seen.get(field) !== value) ambiguous.add(field)
    else seen.set(field, value)
  }
  const get = (f) => (ambiguous.has(f) ? null : (seen.get(f) ?? null))
  const no = /^№\s*(\d{1,9})$/.exec(get('orderNumber') ?? '')?.[1] ?? null
  if (!no || (orderId !== null && orderId !== undefined && String(orderId) !== no)) return null

  const statusBox = new RegExp(`<div\\b[^>]*${cls('product__status')}[^>]*>([\\s\\S]*?)<\\/div>`, 'i').exec(String(html))
  const statusMatch = statusBox && /<p\b[^>]*>\s*Статус:?\s*<\/p>\s*<span\b[^>]*>([\s\S]*?)<\/span>/i.exec(statusBox[1])
  const ten = get('clientPhone') ? phoneDigits(get('clientPhone')) : null
  const priceText = get('price')
  const rec = {
    orderId: no,
    status: statusMatch ? word(text(statusMatch[1])) : null,
    tariff: word(get('tariff')),
    tripAt: get('tripAt') ? dateOf(get('tripAt')) : null,
    priceKopecks: priceText ? amountOf(priceText) : null,
    commissionPct: percentOf(get('commission')),
    paymentMethod: word(get('paymentMethod'), 60),
    clientName: nameOf(get('clientName')),
    clientPhoneLast4: ten ? ten.slice(-4) : null,
    clientPhoneKey: ten && hash ? hash(ten) : null,
    passengers: count(get('passengers')),
    bags: count(get('bags')),
    driverName: nameOf(get('driverName')),
    carMake: word(get('carMake')),
    carModel: word(get('carModel')),
    carColor: word(get('carColor')),
  }
  return { ...rec, found: CARD_OUT.filter((f) => rec[f] !== null), ambiguous: [...ambiguous] }
}

/**
 * The cabinet's three figures, in kopecks: from the sidebar table, the balance checked against its second copy.
 * @param {string} html
 * @returns {{ balanceKopecks: number|null, pendingKopecks: number|null, bonusKopecks: number|null, found: string[], ambiguous: string[] }}
 */
export function parseAccount(html) {
  const h = String(html ?? '')
  const out = { balanceKopecks: null, pendingKopecks: null, bonusKopecks: null }
  const ambiguous = new Set()
  const box = new RegExp(`<div\\b[^>]*${cls('sidebar__header_balance')}[^>]*>([\\s\\S]*?)<\\/table>`, 'i').exec(h)
  const FIELD = { баланс: 'balanceKopecks', 'в ожидании': 'pendingKopecks', бонусов: 'bonusKopecks', бонусы: 'bonusKopecks' }
  const seen = new Map()
  if (box)
    for (const m of box[1].matchAll(/<tr\b[^>]*>\s*<td\b[^>]*>([\s\S]*?)<\/td>\s*<td\b[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/gi)) {
      const f = FIELD[key(m[1])]
      if (!f) continue
      const k = amountOf(text(m[2]))
      if (seen.has(f) && seen.get(f) !== k) ambiguous.add(f)
      else seen.set(f, k)
    }
  const second = new RegExp(`<div\\b[^>]*${cls('user__balance_info')}[^>]*>\\s*<p\\b[^>]*>\\s*Баланс:?\\s*<\\/p>\\s*<p\\b[^>]*>\\s*<span\\b[^>]*>([\\s\\S]*?)<\\/span>`, 'i').exec(h)
  if (second && seen.has('balanceKopecks') && amountOf(text(second[1])) !== seen.get('balanceKopecks')) ambiguous.add('balanceKopecks')
  for (const f of Object.keys(out)) if (seen.has(f) && !ambiguous.has(f)) out[f] = seen.get(f)
  return { ...out, found: Object.keys(out).filter((f) => out[f] !== null), ambiguous: [...ambiguous] }
}
