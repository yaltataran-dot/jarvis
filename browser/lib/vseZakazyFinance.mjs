/**
 * The basis of Vse-Zakazy money figures. NOT wired to the panel, the socket or JARVIS: the business rules are not
 * confirmed yet (see docs/vz-finance-open-questions.md), so nothing here may be spoken to the owner.
 *
 * Money is whole kopecks (integers) and percents are whole basis points (1 % = 100); products are BigInt, rounded half
 * up, so no binary floating point enters a sum. Three different things are never merged: the VALUE of orders (what the
 * card shows), the company's COMMISSION as the card states it for that very order, and money actually received (the
 * source has no payment data, so it is never produced here). No percent is applied to an order whose card has none.
 * Orders without a number («по запросу», unrecognized) are counted apart, never zero. The period is the trip date,
 * as printed by the site in Europe/Moscow.
 */

const NUMBER = /^\d+(?:[.,]\d{1,2})?$/

/** Rubles (number or string like «3500» / «3 500,50») → kopecks; null when it is not an exact amount. */
export function toKopecks(rub) {
  if (rub === null || rub === undefined) return null
  const s = typeof rub === 'number' ? (Number.isFinite(rub) && rub >= 0 ? String(rub) : '') : String(rub).replace(/[\s ]/g, '')
  if (!NUMBER.test(s)) return null
  const [whole, frac = ''] = s.replace(',', '.').split('.')
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'))
}

/** A percent (15, «12,5») → basis points; null when it has more than two decimals or is outside 0–100. */
export function toBasisPoints(pct) {
  const k = toKopecks(pct) // the same exact-decimal rule: 15.25 → 1525
  return k === null || k > 10_000 ? null : k
}

/** kopecks × basis points / 10 000, rounded half up, in integers. */
export function share(kopecks, bp) {
  if (!Number.isSafeInteger(kopecks) || !Number.isSafeInteger(bp)) return null
  return Number((BigInt(kopecks) * BigInt(bp) + 5000n) / 10_000n)
}

/** 123456 → «1 234,56 ₽» */
export function formatRub(kopecks) {
  const sign = kopecks < 0 ? '-' : ''
  const k = Math.abs(kopecks)
  const whole = String(Math.floor(k / 100)).replace(/\B(?=(\d{3})+$)/g, ' ')
  return `${sign}${whole},${String(k % 100).padStart(2, '0')} ₽`
}

/** A price that is not a plausible order price is flagged, never changed or removed: this many times the median. */
export const SUSPICIOUS_X = 10

const median = (xs) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : Math.floor((s[m - 1] + s[m]) / 2)
}

/** One order: its listed value and the commission its own card states. Nothing is guessed. */
export function orderMoney(o) {
  const value = o.priceKind === 'numeric' ? toKopecks(o.priceRub) : null
  const bp = o.commissionPct === null || o.commissionPct === undefined ? null : toBasisPoints(o.commissionPct)
  return {
    id: o.id,
    valueKopecks: value,
    commissionBasisPoints: bp,
    commissionKopecks: value !== null && bp !== null ? share(value, bp) : null,
    why: value === null ? (o.priceKind === 'on_request' ? 'цена «по запросу»' : 'цена не распознана') : bp === null ? 'в карточке нет процента комиссии' : null,
  }
}

/**
 * Listed value and stated commission of the orders whose trip date is in [from, to] (YYYY-MM-DD, inclusive) and whose
 * status is in `statuses` (internal keys; default: every status, reported apart). The answer says what it is NOT.
 * @param {any[]} records @param {{ from?: string|null, to?: string|null, statuses?: string[]|null }} [q]
 */
export function periodMoney(records, { from = null, to = null, statuses = null } = {}) {
  const inPeriod = records.filter((o) => o.section === 'all' && o.tripAt && (!from || o.tripAt.slice(0, 10) >= from) && (!to || o.tripAt.slice(0, 10) <= to) && (!statuses || statuses.includes(o.statusNorm)))
  const per = inPeriod.map(orderMoney)
  const priced = per.filter((m) => m.valueKopecks !== null)
  const med = median(priced.map((m) => m.valueKopecks))
  const suspicious = med ? priced.filter((m) => m.valueKopecks >= SUSPICIOUS_X * med).map((m) => m.id) : []
  const withCommission = per.filter((m) => m.commissionKopecks !== null)
  const sum = (xs) => xs.reduce((a, b) => a + b, 0)
  const byStatus = {}
  for (const o of inPeriod) {
    const m = per[inPeriod.indexOf(o)]
    const b = (byStatus[o.statusNorm ?? 'unknown'] ??= { orders: 0, valueKopecks: 0 })
    b.orders++
    b.valueKopecks += m.valueKopecks ?? 0
  }
  return {
    orders: inPeriod.length,
    listedValueKopecks: sum(priced.map((m) => m.valueKopecks)),
    ordersWithoutNumericPrice: inPeriod.length - priced.length,
    statedCommissionKopecks: sum(withCommission.map((m) => m.commissionKopecks)),
    ordersWithoutStatedCommission: priced.length - withCommission.length,
    byStatus,
    suspiciousIds: suspicious,
    isNot: ['деньги, фактически полученные (данных об оплате нет)', 'чистая прибыль (данных о расходах нет)', 'подтверждённый доход компании (индивидуальные условия комиссии не известны)', 'оборот по закрытым платежам: статус «Завершён» не доказывает оплату'],
  }
}
