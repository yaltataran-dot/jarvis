/**
 * Vse-Zakazy cabinet page → the three figures a dispatcher asks about: the balance, the money pending and the bonuses.
 * Pure functions, no I/O, NOT wired to anything and never run against the real cabinet yet (plan:
 * ./VZ_IMPLEMENTATION_PLAN.md, direction B).
 *
 * Read by LABELS, as the order page is (labelPairs). Amounts are whole kopecks (toKopecks of the finance basis), a
 * minus sign is kept. A figure the page does not carry — or carries twice with different values — is null: it is never
 * guessed, and a label that is not listed is not read. What the numbers MEAN (is «Баланс» the money available to
 * withdraw?) is the owner's to confirm before they are spoken; this module only reads what is printed.
 */

import { labelKey, labelPairs } from './vseZakazyDetailParse.mjs'
import { toKopecks } from './vseZakazyFinance.mjs'

export const ACCOUNT_LABELS = Object.freeze({
  balanceKopecks: ['баланс', 'мой баланс', 'основной баланс', 'на счету', 'остаток на счете'],
  pendingKopecks: ['в ожидании', 'средства в ожидании', 'ожидает', 'ожидают зачисления', 'на удержании', 'в обработке'],
  bonusKopecks: ['бонусы', 'бонусный баланс', 'бонусов', 'баллы', 'бонусные баллы'],
})
const FIELD_OF = new Map(Object.entries(ACCOUNT_LABELS).flatMap(([f, ls]) => ls.map((l) => [l, f])))

/** «12 345,67 ₽», «−120 руб.», «0» → kopecks; null when the text is not exactly one amount. */
export function amountOf(v) {
  const s = String(v ?? '').replace(/[\s ]+/g, ' ').trim()
  const m = /^([-−–])?\s*(\d[\d ]*(?:[.,]\d{1,2})?)\s*(?:₽|руб(?:\.|лей|ля)?|р\.?)?$/iu.exec(s)
  if (!m) return null
  const k = toKopecks(m[2])
  return k === null ? null : m[1] ? -k : k
}

/**
 * @param {string} html
 * @returns {{ balanceKopecks: number|null, pendingKopecks: number|null, bonusKopecks: number|null, found: string[], ambiguous: string[] }}
 */
export function parseAccountPage(html) {
  const seen = new Map()
  const ambiguous = new Set()
  for (const [label, value] of labelPairs(html)) {
    const field = FIELD_OF.get(labelKey(label))
    if (!field) continue
    const k = amountOf(value)
    if (k === null) continue
    if (seen.has(field) && seen.get(field) !== k) ambiguous.add(field)
    else seen.set(field, k)
  }
  const out = { balanceKopecks: null, pendingKopecks: null, bonusKopecks: null }
  for (const f of Object.keys(out)) if (seen.has(f) && !ambiguous.has(f)) out[f] = seen.get(f)
  return { ...out, found: Object.keys(out).filter((f) => out[f] !== null), ambiguous: [...ambiguous] }
}
