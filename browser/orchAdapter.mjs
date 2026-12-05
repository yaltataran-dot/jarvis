/**
 * The same routes the panel is to serve (`/vz/order/{id}/detail`, `/vz/details`, `/vz/account`), answered by reading the
 * page through the authorised browser instead — so the tools `vz_detail`, `vz_find`, `vz_account` work unchanged on either
 * source. PREPARED, NOT CONNECTED: server.mjs does not build it, and it is off unless JARVIS_VZ_BROWSER=1.
 *
 * LIVE ONLY, NOTHING KEPT: a page is read when it is asked for, parsed, answered and forgotten. No file of names or numbers
 * is written, so no retention rule is needed — and so there is no search by driver, client or phone (that needs the store of
 * the server path), which this adapter says plainly. No phone leaves it, not even its last four digits: an answer goes
 * to the model and from there into what the conversation keeps (bridge/vzPrivacy.mjs).
 *
 * `composeOrch(panel, browser)` sends the three routes here and everything else to the panel's socket.
 *
 * PARSERS: the theme's real markup (vzPageParse, seen 2026-10-28) first. When a page carries that markup it is the only
 * parser used — a card whose number is not the one asked for is refused, never handed to the prepared lib/ parser (which
 * would take an unrecognised number for the asked one). The lib/ parsers are kept for pages without that markup.
 * The answer keeps its shape, so the bridge's whitelists hold: the card's other fields (price, tariff, car…) stay here.
 */

import { BrowserBlocked } from './vzBrowser.mjs'
import { parseOrderPage } from './lib/vseZakazyDetailParse.mjs'
import { parseAccountPage } from './lib/vseZakazyAccountParse.mjs'
import { cardTriples, parseAccount, parseCard } from './vzPageParse.mjs'

export const browserEnabled = (env = process.env) => env.JARVIS_VZ_BROWSER === '1'

const ok = (body) => ({ ok: true, status: 200, body })
const refuse = (status, body) => ({ ok: false, status, body })
const OFF = refuse(200, { enabled: false, note: 'Чтение через браузер выключено.' })
const NEEDS_LOGIN = refuse(409, { enabled: true, error: 'Браузер не авторизован: владелец ещё не вошёл в диспетчерскую (или сессия закончилась). Сведений нет.', kind: 'login_required' })
const AUTH_UNCLEAR = refuse(409, { enabled: true, error: 'Не удалось убедиться, что браузер авторизован: признаки на странице противоречат друг другу. Сведений нет.', kind: 'auth_ambiguous' })
const BLOCKED_TEXT = {
  path: 'Эту страницу читать нельзя.',
  limit: 'Достигнут предел чтений страниц за час — это ограничение самого JARVIS, не сайта. Сведений нет; можно повторить позже.',
  limited: 'Сайт попросил остановиться (ограничение или проверка). Чтение остановлено до решения владельца.',
}
const notOk = (state) => (state === 'ambiguous' ? AUTH_UNCLEAR : NEEDS_LOGIN)

/** One order page → the record the routes answer with, or null. Real markup only when the page has it; else the prepared parser. */
function orderRecord(html, orderId) {
  if (cardTriples(html) !== null) {
    const c = parseCard(html, { orderId })
    return c && { orderId: c.orderId, driverName: c.driverName, clientName: c.clientName, createdAt: null, takenAt: null, paymentMethod: c.paymentMethod }
  }
  return parseOrderPage(html, { orderId })
}

/** The cabinet → kopecks of the three figures. Real markup when it is there (even if a figure is ambiguous); else the prepared parser. */
function accountFigures(html) {
  const a = parseAccount(html)
  return a.found.length || a.ambiguous.length ? a : parseAccountPage(html)
}

/**
 * @param {object} o
 * @param {{ read: (path: string) => Promise<{ state: string, html: string }> }} o.browser
 * @param {Record<string, string|undefined>} [o.env]
 * @param {(id: string) => string} [o.orderPath]  The page of an order. Default: the theme's permalink redirect (confirmed 2026-10-28: «/?p=N» → the order's page).
 * @param {() => number} [o.now]
 */
export function createBrowserOrch({ browser, env = process.env, orderPath = (id) => `/?p=${id}`, now = () => Date.now() }) {
  let accountCache = null
  const guard = async (fn) => {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof BrowserBlocked) return refuse(err.kind === 'path' ? 400 : 429, { enabled: true, error: BLOCKED_TEXT[err.kind] ?? BLOCKED_TEXT.limited, kind: err.kind })
      return { ok: false, status: 0, error: 'failed' }
    }
  }

  return {
    /** @returns {Promise<{ ok: boolean, status: number, body?: any, error?: string }>}  Like the panel's client; `probe` loads nothing. */
    async call(method, path, _body, opts = {}) {
      if (method !== 'GET') return refuse(404, { error: 'Нет такого адреса.' })
      const u = new URL(path, 'http://x')
      const one = /^\/vz\/order\/(\d{1,9})\/detail$/.exec(u.pathname)
      const known = one || u.pathname === '/vz/details' || u.pathname === '/vz/account'
      if (!known) return refuse(404, { error: 'Нет такого адреса.' })
      if (!browserEnabled(env)) return OFF
      if (opts.probe) return ok({ enabled: true })

      if (one) {
        return guard(async () => {
          const r = await browser.read(orderPath(one[1]))
          if (r.state !== 'ok') return notOk(r.state)
          const rec = orderRecord(r.html, one[1])
          if (!rec) return refuse(404, { enabled: true, error: 'Страница заказа открылась, но номер заказа на ней не распознан: карточка не прочитана.', kind: 'not_stored' })
          return ok({
            enabled: true,
            at: new Date(now()).toISOString(),
            record: { orderId: rec.orderId, driverName: rec.driverName, clientName: rec.clientName, phone: null, createdAt: rec.createdAt, takenAt: rec.takenAt, paymentMethod: rec.paymentMethod, fetchedAt: new Date(now()).toISOString() },
          })
        })
      }
      if (u.pathname === '/vz/account') {
        if (accountCache && now() - accountCache.at < 60_000) return ok({ enabled: true, at: new Date(now()).toISOString(), account: accountCache.view(now()) })
        return guard(async () => {
          const r = await browser.read('/account/')
          if (r.state !== 'ok') return notOk(r.state)
          const a = accountFigures(r.html)
          if (!a.found.length) return refuse(404, { enabled: true, error: 'Страница кабинета открылась, но ни одной суммы на ней не распознано. Цифр нет.', kind: 'not_stored' })
          const readAt = now()
          const rub = (k) => (k === null ? null : k / 100)
          accountCache = { at: readAt, view: (t) => ({ balanceRub: rub(a.balanceKopecks), pendingRub: rub(a.pendingKopecks), bonusRub: rub(a.bonusKopecks), fetchedAt: new Date(readAt).toISOString(), ageMinutes: Math.round((t - readAt) / 60000), stale: false }) }
          return ok({ enabled: true, at: new Date(readAt).toISOString(), account: accountCache.view(readAt) })
        })
      }
      // /vz/details: a search needs the store of the server path.
      return refuse(501, { enabled: true, error: 'Поиск по водителю, клиенту и телефону через браузер невозможен: карточки не хранятся. Можно читать одну карточку по номеру заказа.', kind: 'not_supported' })
    },
  }
}

/** Three routes to the browser, the rest to the panel's socket. */
export function composeOrch(panel, browserOrch) {
  const mine = (path) => /^\/vz\/(?:order\/\d{1,9}\/detail|details|account)(?:\?|$)/.test(path)
  return { call: (method, path, body, opts) => (mine(path) ? browserOrch.call(method, path, body, opts) : panel.call(method, path, body, opts)) }
}
