import { createHash } from 'node:crypto'

/**
 * Normalisation of what a card shows. The original text always stays next to the normalised value (fields.value_raw
 * / value_norm); nothing here invents a value: a text that is not a phone, a date, an amount or a number stays text.
 */

export const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

/** A field's name as a key: case, «ё», the closing colon and runs of space do not make two names different. */
export const normLabel = (s) => squash(s).toLowerCase().replace(/ё/g, 'е').replace(/[:：]+$/u, '').trim()

/** Russian numbers: 8… and 7… and a bare ten digits are the same number. Anything shorter than seven digits is not a phone. */
export function normPhone(s) {
  const d = String(s ?? '').replace(/\D/g, '')
  if (d.length === 11 && (d[0] === '7' || d[0] === '8')) return `+7${d.slice(1)}`
  if (d.length === 10) return `+7${d}`
  return d.length >= 7 && d.length <= 15 ? `+${d}` : null
}

/** «dd.mm.yyyy[ hh:mm]» or ISO → «yyyy-mm-ddThh:mm» (the site shows Moscow time; no zone is invented). */
export function normDate(s) {
  const t = squash(s)
  let m = /(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\D+(\d{1,2}):(\d{2}))?/.exec(t)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}${m[4] ? `T${m[4].padStart(2, '0')}:${m[5]}` : ''}`
  m = /(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(t)
  return m ? `${m[1]}-${m[2]}-${m[3]}${m[4] ? `T${m[4]}:${m[5]}` : ''}` : null
}

/** An amount in roubles → kopecks (an integer); null when the text carries no amount. */
export function normMoney(s) {
  const m = /(-?\d[\d\s ]*)(?:[.,](\d{1,2}))?\s*(?:₽|руб)/iu.exec(squash(s))
  return m ? Number(m[1].replace(/\D/g, '')) * 100 + Number((m[2] ?? '0').padEnd(2, '0')) : null
}

export function normPercent(s) {
  const m = /^\s*(\d{1,3}(?:[.,]\d+)?)\s*%\s*$/.exec(squash(s))
  return m ? Number(m[1].replace(',', '.')) : null
}

/** What a value is, and its normalised form (always a string, or null for plain text). */
export function classify(label, value) {
  const v = squash(value)
  if (v === '') return { kind: 'empty', norm: null }
  const l = normLabel(label)
  if (/телефон|номер клиента|\btel\b|phone/.test(l) || /^\+?[\d\s()-]{10,}$/.test(v)) {
    const p = normPhone(v)
    if (p) return { kind: 'phone', norm: p }
  }
  const money = normMoney(v)
  if (money !== null) return { kind: 'money', norm: String(money) }
  const pct = normPercent(v)
  if (pct !== null) return { kind: 'percent', norm: String(pct) }
  const date = normDate(v)
  if (date && /^\D*\d{1,2}\.\d{1,2}\.\d{4}|^\d{4}-\d{2}-\d{2}/.test(v)) return { kind: 'datetime', norm: date }
  if (/^\d{1,9}$/.test(v)) return { kind: 'number', norm: v }
  return { kind: 'text', norm: null }
}

/** Letters → a/A, digits → 9: what a value LOOKS like, for reports that must not carry a value. */
export const shapeOf = (v) => squash(v).slice(0, 40).replace(/\p{Lu}/gu, 'A').replace(/\p{Ll}/gu, 'a').replace(/\d/g, '9')

/** A label as it may be printed: itself when it reads like a UI label, otherwise its shape. */
export const safeLabel = (l) => {
  const s = squash(l)
  return s.length <= 48 && !/\d|@|\//.test(s) ? s : `~${shapeOf(s)}`
}

/** A person's name as a key: case, «ё», order of nothing else (no guessing which word is the surname). */
export const normName = (s) => squash(s).toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\s-]/gu, '').replace(/\s+/g, ' ').trim()

export const hashOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
