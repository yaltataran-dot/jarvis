/**
 * Vse-Zakazy order PAGE → the few person-related fields the dispatcher's questions need. Pure functions, no I/O,
 * and NOT wired to the sync, the panel or the socket: nothing here runs against the real site (the plan:
 * ./VZ_IMPLEMENTATION_PLAN.md, direction A).
 *
 * What may leave this module — and nothing else: the order number, the driver's name, the client's name, the LAST FOUR
 * DIGITS of the client's phone plus a keyed hash of the whole number (so an order can be found by number without the
 * number being kept), the date the order was created, the date a driver took it and the payment method. A field the
 * page does not carry is null, never a guess. Addresses, comments, e-mails and the phone itself are not extracted:
 * their labels are not even looked at.
 *
 * The markup of the real order page is not known yet. The page is therefore read by LABELS («Водитель:», «Телефон:»,
 * «Дата создания:»…) in the three ways a theme writes label/value pairs — the `…_name`/`…_val` paragraphs the order
 * cards already use, `<dt>/<dd>` and `<th>/<td>` — and a label that is not on the list is ignored. A sample page from
 * the owner (step 0 of the plan) settles the labels; only the LABELS table below should then need a change.
 */

import { createHmac } from 'node:crypto'

export const DETAIL_FIELDS = Object.freeze(['orderId', 'driverName', 'clientName', 'phoneLast4', 'phoneKey', 'createdAt', 'takenAt', 'paymentMethod'])

/** Lower case, ё as е, no colon, one space: how a label is compared. */
export const labelKey = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[:：]+\s*$/u, '')
    .replace(/\s+/g, ' ')
    .trim()

/** Which field a label belongs to. Only these — everything else (addresses, comments, e-mail…) is never read. */
export const LABELS = Object.freeze({
  driverName: ['водитель', 'исполнитель', 'водитель заказа'],
  clientName: ['клиент', 'заказчик', 'имя клиента'],
  phone: ['телефон', 'телефон клиента', 'контактный телефон'],
  createdAt: ['дата создания', 'создан', 'создано', 'дата создания заказа'],
  takenAt: ['дата принятия', 'принят', 'принято', 'принят водителем', 'дата принятия водителем', 'принят в работу', 'взят в работу'],
  paymentMethod: ['способ оплаты', 'оплата', 'форма оплаты', 'вид оплаты'],
})
const FIELD_OF = new Map(Object.entries(LABELS).flatMap(([field, labels]) => labels.map((l) => [l, field])))

const ABSENT = new Set(['', '-', '—', '–', 'нет', 'не указан', 'не указана', 'не указано', 'неизвестно', 'n/a', 'null'])

const decode = (s) =>
  String(s)
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&laquo;/g, '«')
    .replace(/&raquo;/g, '»')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&amp;/g, '&')
const text = (html) => decode(String(html).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()

/**
 * Every label/value pair of a page, as [label, value] in plain text, in page order.
 * @param {string} html
 * @returns {Array<[string, string]>}
 */
export function labelPairs(html) {
  const h = String(html ?? '')
  const out = []
  const push = (a, b) => {
    const label = text(a)
    if (label && label.length <= 80) out.push([label, text(b)])
  }
  for (const m of h.matchAll(/<(\w+)\b[^>]*class\s*=\s*["'][^"']*_name\b[^"']*["'][^>]*>([\s\S]*?)<\/\1>\s*<(\w+)\b[^>]*class\s*=\s*["'][^"']*_val\b[^"']*["'][^>]*>([\s\S]*?)<\/\3>/gi)) push(m[2], m[4])
  for (const m of h.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)) push(m[1], m[2])
  for (const m of h.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>\s*<td\b[^>]*>([\s\S]*?)<\/td>/gi)) push(m[1], m[2])
  return out
}

const tidy = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const present = (v) => !ABSENT.has(tidy(v).toLowerCase())

/** A name: short, and not a phone number or an e-mail address that landed in the wrong field. */
function nameOf(v) {
  const s = tidy(v)
  if (!present(s) || s.length > 80 || /@/.test(s) || /\d{5,}/.test(s.replace(/[\s()+-]/g, ''))) return null
  return s
}

/** «31.10.2026 14:05», «31.10.2026», «2026-10-31 14:05» → «2026-10-31T14:05» / «2026-10-31» (the site's Moscow wall time); null otherwise. */
export function dateOf(v) {
  const s = tidy(v)
  let y, mo, d, hh, mi
  let m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:,?\s+(?:в\s+)?(\d{1,2}):(\d{2}))?$/u.exec(s)
  if (m) [, d, mo, y, hh, mi] = m
  else if ((m = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{1,2}):(\d{2}))?$/.exec(s))) [, y, mo, d, hh, mi] = m
  else return null
  const t = Date.UTC(+y, +mo - 1, +d)
  const back = new Date(t)
  if (back.getUTCFullYear() !== +y || back.getUTCMonth() !== +mo - 1 || back.getUTCDate() !== +d) return null
  if (hh !== undefined && (+hh > 23 || +mi > 59)) return null
  const day = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  return hh === undefined ? day : `${day}T${String(hh).padStart(2, '0')}:${mi}`
}

/** The ten significant digits of a Russian number («8 900 123-45-67», «+7 (900) 123 45 67»); null when it is not one. */
export function phoneDigits(v) {
  const d = String(v ?? '').replace(/\D/g, '')
  if (d.length === 11 && (d[0] === '7' || d[0] === '8')) return d.slice(1)
  return d.length === 10 ? d : null
}

/** The keyed hash a phone is found by: the same number always gives the same key; the number cannot be read back. */
export const phoneHasher = (secret) => (ten) => createHmac('sha256', secret).update(`phone:${ten}`).digest('hex')

/** The number of the order the page is about: the card's `zakaz-id`, or the «№…» in its head. */
export function orderIdOf(html) {
  const ids = new Set()
  for (const m of String(html ?? '').matchAll(/\bzakaz-id\s*=\s*["']?(\d{1,9})["']?/gi)) ids.add(m[1])
  for (const m of String(html ?? '').matchAll(/product__card_number[^>]*>\s*№\s*(\d{1,9})/gi)) ids.add(m[1])
  return ids.size === 1 ? [...ids][0] : null
}

/**
 * @param {string} html
 * @param {{ orderId?: string|null, hash?: (ten: string) => string }} [o]  `hash` makes the phone key; without it there is none.
 * @returns {null | { orderId: string, driverName: string|null, clientName: string|null, phoneLast4: string|null, phoneKey: string|null,
 *   createdAt: string|null, takenAt: string|null, paymentMethod: string|null, found: string[], ignoredPairs: number }}
 *   null when the order cannot be identified: a page of unknown number is not stored under a guess.
 */
export function parseOrderPage(html, { orderId = null, hash = null } = {}) {
  const page = orderIdOf(html)
  const id = orderId !== null && orderId !== undefined ? String(orderId) : page
  if (!id || !/^\d{1,9}$/.test(id) || (page && page !== id)) return null

  const rec = { orderId: id, driverName: null, clientName: null, phoneLast4: null, phoneKey: null, createdAt: null, takenAt: null, paymentMethod: null }
  const seen = new Map() // field → the first value; a second, different one makes the field ambiguous and it is dropped
  let ignored = 0
  for (const [label, value] of labelPairs(html)) {
    const field = FIELD_OF.get(labelKey(label))
    if (!field) {
      ignored++
      continue
    }
    if (!present(value)) continue
    if (seen.has(field) && seen.get(field) !== tidy(value)) seen.set(field, null)
    else if (!seen.has(field)) seen.set(field, tidy(value))
  }
  const get = (f) => seen.get(f) ?? null
  rec.driverName = get('driverName') && nameOf(get('driverName'))
  rec.clientName = get('clientName') && nameOf(get('clientName'))
  rec.createdAt = get('createdAt') && dateOf(get('createdAt'))
  rec.takenAt = get('takenAt') && dateOf(get('takenAt'))
  const pay = get('paymentMethod')
  rec.paymentMethod = pay && pay.length <= 60 && !/@|\d{6,}/.test(pay) ? pay : null
  const ten = get('phone') ? phoneDigits(get('phone')) : null
  if (ten) {
    rec.phoneLast4 = ten.slice(-4)
    rec.phoneKey = hash ? hash(ten) : null
  }
  const found = DETAIL_FIELDS.filter((f) => f !== 'orderId' && rec[f] !== null)
  return { ...rec, found, ignoredPairs: ignored }
}
