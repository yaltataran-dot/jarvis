#!/usr/bin/env node
/**
 * What a real page holds, WITHOUT its values: for step 3 of the plan, to learn the labels and the shape of each value
 * («Телефон: +9 (999) 999-99-99», «Водитель: Aaaaaaa Aaaaa») while no name, number or amount is printed, kept or sent.
 *
 *   node browser/inspect.mjs /account/            the cabinet
 *   node browser/inspect.mjs '/?p=27504'          one order (the permalink redirect to its page)
 *
 * Needs the owner's session in browser/profile (login.mjs). Reads ONE page through vzBrowser (read-only, allowed pages
 * only, stops on 403/429/CAPTCHA) and prints: the final template, how many label/value pairs of each kind it found,
 * which labels the parsers know, which they do not, and the shapes. It writes nothing.
 *
 * Nothing taken from the page is printed as it is unless it is one of the parsers' own labels or looks like a label
 * (ends with a colon, short, no digits, «@» or «/»): a «label» is only an element with a `…_name` class, a <dt> or a
 * <th>, and the theme may well put a client's name in such an element. Everything else — values, other «labels», body
 * classes outside a short list, error messages (which may carry a URL with a slug) — is shaped or dropped.
 */
import { createVzBrowser, templateOf } from './vzBrowser.mjs'
import { labelKey, labelPairs, LABELS, orderIdOf } from './lib/vseZakazyDetailParse.mjs'
import { ACCOUNT_LABELS } from './lib/vseZakazyAccountParse.mjs'
import { parseAccount, parseCard } from './vzPageParse.mjs'

/** A value's shape: letters → a/A, digits → 9, everything else kept. Never the value. */
export const shapeOf = (v) =>
  String(v ?? '')
    .slice(0, 60)
    .replace(/\p{Lu}/gu, 'A')
    .replace(/\p{Ll}/gu, 'a')
    .replace(/\d/g, '9')

const KNOWN = new Set([...Object.values(LABELS).flat(), ...Object.values(ACCOUNT_LABELS).flat()])

/** A label as it may be printed: itself when it is one of ours or looks like a label, else «~» and its shape. */
export function safeLabel(raw) {
  const key = labelKey(raw)
  if (KNOWN.has(key)) return key
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim()
  return /[:：]$/u.test(s) && s.length <= 40 && !/[\d@/\\]/.test(s) ? key : `~${shapeOf(s)}`
}

/** Body classes that say what kind of page it is; any other class (a slug, an id) is only counted. */
const SAFE_BODY_CLASS = /^(?:logged-in|admin-bar|no-customize-support|customize-support|home|blog|page|single|archive|search|error404|single-product|woocommerce(?:-[a-z]+)?|page-template(?:-default)?|wp-embed-responsive|theme-ug-transfer-operator)$/

/** An error as it may be printed: its kind, the message without URLs, paths, digits or any non-ASCII text (a page's words). */
export const safeError = (e) => ({
  state: 'error',
  kind: e?.kind ?? e?.name ?? 'Error',
  message: String(e?.message ?? e)
    .split('\n')[0]
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/\/\S*/g, '<path>')
    .replace(/\d/g, '9')
    .replace(/[^\x20-\x7e]+/g, '…')
    .slice(0, 120),
})

/** @param {string} html @param {string|null} [expectId] the order number the page should be about */
export function describePage(html, expectId = null) {
  const pairs = labelPairs(html)
  const classes = /<body[^>]*class\s*=\s*["']([^"']*)["']/i.exec(html)?.[1]?.split(/\s+/).filter(Boolean) ?? []
  const pageId = orderIdOf(html)
  return {
    pairs: pairs.length,
    known: pairs.filter(([l]) => KNOWN.has(labelKey(l))).map(([l, v]) => ({ label: labelKey(l), shape: shapeOf(v) })),
    unknownLabels: [...new Set(pairs.filter(([l]) => !KNOWN.has(labelKey(l))).map(([l]) => safeLabel(l)))].slice(0, 60),
    hasOrderId: /zakaz-id|product__card_number/.test(html),
    ...(expectId ? { orderIdFound: pageId !== null, orderIdMatches: pageId === expectId } : {}),
    bodyClasses: classes.filter((c) => SAFE_BODY_CLASS.test(c)),
    otherBodyClasses: classes.filter((c) => !SAFE_BODY_CLASS.test(c)).length,
  }
}

/**
 * What the real-markup parsers (vzPageParse) take from the page: which fields, which are missing or ambiguous, and the
 * shape of each — a number is only «number», a text its shape. Never a value.
 */
export function parsedShapes(html, { account = false, expectId = null } = {}) {
  const r = account ? parseAccount(html) : parseCard(html, { orderId: expectId })
  if (!r) return { recognised: false }
  const { found, ambiguous, ...fields } = r
  return {
    recognised: true,
    found,
    missing: Object.keys(fields).filter((k) => fields[k] === null),
    ambiguous,
    shapes: Object.fromEntries(found.map((k) => [k, typeof fields[k] === 'number' ? 'number' : shapeOf(fields[k])])),
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const path = process.argv[2]
  if (!path) throw new Error('usage: inspect.mjs <path>')
  const expectId = /^\/\?p=(\d{1,9})$/.exec(path)?.[1] ?? null
  const vb = createVzBrowser({ log: (l) => console.log(l) })
  try {
    const r = await vb.read(path)
    console.log(JSON.stringify(r.state === 'ok' ? { template: templateOf(path), ...describePage(r.html, expectId), parsed: parsedShapes(r.html, { account: path === '/account/', expectId }) } : { state: r.state, signals: r.signals }, null, 1))
  } catch (e) {
    console.log(JSON.stringify(safeError(e)))
    process.exitCode = 1
  } finally {
    await vb.close()
  }
}
