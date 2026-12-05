#!/usr/bin/env node
/**
 * The SKELETON of one real page, to learn where its fields sit — tags, safe classes, labels, and the KIND of each text
 * («phone», «date», «money», «text(2w)»), never the text. For an order page, whether a number on it is the order asked
 * for («№=match»), never the number itself.
 *
 *   node browser/structure.mjs /account/
 *   node browser/structure.mjs '/?p=27781'
 *
 * Reads ONE page through vzBrowser (read-only, allowed pages, stops on 403/429/CAPTCHA). The HTML stays in memory: it is
 * laid into a second, empty Chromium with JavaScript off and no network, the skeleton is taken there, and only the
 * skeleton is printed. Nothing is written. Printed as it is: tags, class/id tokens without digits (and not slug-like),
 * input types, texts that end with a colon or consist only of the words in VOCAB, and the text of a field-label element
 * (…_title, page__subtitle) without digits, «@» or «/». Everything else is its kind.
 */
import { chromium } from 'playwright-core'
import { createVzBrowser, DEFAULT_EXECUTABLE, templateOf } from './vzBrowser.mjs'
import { safeError } from './inspect.mjs'

/** Runs INSIDE the page (serialised): self-contained. @param {string|null} expectId */
export function skeleton(expectId) {
  const VOCAB = new Set(('статус тариф откуда куда дата время цена стоимость водитель водителя клиент клиента телефон комментарий оплата оплаты способ форма вид ' +
    'баланс бонусы бонусов баллы ожидании ожидает средства в на по от до с и или заказ заказа заказы номер пассажиры пассажиров багаж автомобиль машина класс рейс ' +
    'создан создания создано принят принятия принято водителем работу поездки подачи итого комиссия комиссии сумма руб км мин минут час часов ' +
    'закрыть редактировать удалить сохранить отменить изменить снять продажу продажи выставить взять email почта имя фамилия профиль настройки пароль пароля новый ' +
    'повторите текущий выйти выход кабинет личный мои главная завершен завершён закрыт закрытые выполняется удален удалён модерации сторонние ' +
    'стандарт комфорт срочный минивэн бизнес детское кресло табличка встреча аэропорт вокзал информация данные контакты история вывод вывести пополнить').split(' '))
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'TEMPLATE', 'IFRAME', 'LINK', 'META', 'HEAD', 'IMG', 'BR', 'HR', 'PICTURE', 'SOURCE', 'VIDEO', 'CANVAS'])
  const token = (t) => (/^[A-Za-z_-]{1,32}$/.test(t) && (t.match(/-/g) || []).length <= 3 ? t : '?')
  // A theme's field-label element (…_title, page__subtitle): its text is a label and is printed when it looks like one.
  // Never …_name: that class holds the user's own name in the sidebar.
  const isTitle = (el) => [...el.classList].some((c) => /(?:^|_)title$/.test(c) || c === 'page__subtitle')
  const kind = (raw, title = false) => {
    const t = raw.replace(/\s+/g, ' ').trim()
    if (!t) return null
    if (title && t.length <= 40 && !/[\d@/\\]/.test(t)) return JSON.stringify(t)
    if (/[:：]$/.test(t) && t.length <= 40 && !/[\d@/\\]/.test(t)) return JSON.stringify(t)
    const words = t.toLowerCase().replace(/[«»"'.,:;!?()—–-]/g, ' ').split(/\s+/).filter(Boolean)
    if (words.length && t.length <= 40 && words.every((w) => VOCAB.has(w))) return JSON.stringify(t)
    const no = /^№\s*(\d{1,9})$/.exec(t)
    if (no) return expectId ? `№=${no[1] === expectId ? 'match' : 'other'}` : '№=number'
    if (/^[+]?[78]?[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}$/.test(t)) return 'phone'
    if (/^\d{1,2}\.\d{1,2}\.\d{4}(?:,?\s+(?:в\s+)?\d{1,2}:\d{2})?$/.test(t)) return /:/.test(t) ? 'datetime' : 'date'
    if (/^\d{1,2}:\d{2}$/.test(t)) return 'time'
    if (/^[-−]?\d[\d\s]*(?:[.,]\d{1,2})?\s*(?:₽|руб\.?|р\.)(?:\s*\/\s*\d{1,3}\s*%)?$/i.test(t)) return /%/.test(t) ? 'money/percent' : 'money'
    if (/^\d{1,3}(?:[.,]\d+)?\s*%$/.test(t)) return 'percent'
    if (/^\d+$/.test(t)) return `number(${t.length}d)`
    if (/^\S+@\S+\.\S+$/.test(t)) return 'email'
    if (/^(?:https?:)?\/\//i.test(t)) return 'url'
    return `text(${words.length}w)`
  }
  const sig = (el) => {
    let s = el.tagName.toLowerCase()
    if (el.id) s += '#' + token(el.id)
    for (const c of el.classList) s += '.' + token(c)
    if (el.hasAttribute('zakaz-id')) s += `[zakaz-id=${expectId && el.getAttribute('zakaz-id') === expectId ? 'match' : 'other'}]`
    if (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') {
      s += `[type=${token(el.getAttribute('type') || el.tagName.toLowerCase())}]`
      if (el.getAttribute('name')) s += `[name=${token(el.getAttribute('name'))}]`
      if (el.value) s += '[has-value]'
    }
    if (el.tagName === 'A') {
      const h = el.getAttribute('href') || ''
      s += `[href:${/logout/.test(h) ? 'logout' : /^#|^javascript:/i.test(h) || !h ? 'none' : /\/product\//.test(h) ? 'order' : /^https?:\/\//i.test(h) && !h.includes(location.host || 'vse-zakazy.ru') ? 'external' : 'site'}]`
    }
    if (el.tagName === 'FORM') s += `[method=${token((el.getAttribute('method') || 'get').toLowerCase())}]`
    return s
  }
  let budget = 900
  const render = (el, depth) => {
    if (SKIP.has(el.tagName) || depth > 30) return []
    if (--budget < 0) return []
    const texts = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => kind(n.textContent, isTitle(el))).filter(Boolean)
    const head = '  '.repeat(depth) + sig(el) + (texts.length ? ' ' + texts.join(' ') : '')
    const kids = [...el.children].map((c) => render(c, depth + 1).join('\n')).filter(Boolean)
    const out = [head]
    // Repeated siblings (lists of cards, rows) are shown once with a count.
    for (let i = 0; i < kids.length; ) {
      let j = i
      while (j + 1 < kids.length && kids[j + 1] === kids[i]) j++
      out.push(j > i ? kids[i] + `   ×${j - i + 1}` : kids[i])
      i = j + 1
    }
    return out
  }
  return { lines: document.body ? render(document.body, 0) : [], truncated: budget < 0 }
}

/** The skeleton of an HTML string, taken in an empty Chromium: JavaScript off, every request refused. */
export async function skeletonOf(html, expectId = null, executablePath = DEFAULT_EXECUTABLE) {
  const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: false, args: ['--disable-background-networking', '--no-first-run'] })
  try {
    const ctx = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: 'block' })
    await ctx.route('**/*', (r) => r.abort('blockedbyclient'))
    const page = await ctx.newPage()
    await page.setContent(html, { waitUntil: 'domcontentloaded' })
    return await page.evaluate(skeleton, expectId)
  } finally {
    await browser.close()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const path = process.argv[2]
  if (!path) throw new Error('usage: structure.mjs <path>')
  const expectId = /^\/\?p=(\d{1,9})$/.exec(path)?.[1] ?? null
  const vb = createVzBrowser({ log: (l) => console.log(l) })
  try {
    const r = await vb.read(path)
    if (r.state !== 'ok') console.log(JSON.stringify({ template: templateOf(path), state: r.state, signals: r.signals }))
    else {
      const { lines, truncated } = await skeletonOf(r.html, expectId)
      console.log(JSON.stringify({ template: templateOf(path), state: r.state, signals: r.signals, truncated }))
      console.log(lines.join('\n'))
    }
  } catch (e) {
    console.log(JSON.stringify(safeError(e)))
    process.exitCode = 1
  } finally {
    await vb.close()
  }
}
