/**
 * Reading Vse-Zakazy pages through an authorised Chromium of JARVIS's own. PREPARED, NOT CONNECTED: nothing in the bridge
 * imports this, and nothing here has been pointed at the real site. The owner logs in by hand (see LOGIN.md); this module
 * only ever reads what that session can see.
 *
 *   own profile      browser/profile, mode 0700 — not the panel's session, not another Claude profile
 *   no open port     Playwright drives Chromium over a pipe; no debugging port is opened (checked in the tests)
 *   read-only        every request that is not GET/HEAD is aborted, so a script or a form on a page cannot post, delete
 *                    or pay; the code never clicks or types; there is no method here that does
 *   only these pages navigation is allowed to the list pages, an order page, the cabinet — nothing else (ALLOWED); other
 *                    origins (trackers, third parties) are blocked as well
 *   stops, never forces   403/429, a CAPTCHA, a challenge page: BrowserBlocked, and every later call is refused until a
 *                    person calls resume() — there is no retry and no way round, as in the panel's STRICT mode
 *   slow             a pause between pages (paceMs, 3 s like the panel) and a cap of pages per run
 *   quiet logs       a page is logged by its template («/product/*-N/»), its state and status: no query string, no
 *                    cookie, no text of a page, no name, no number
 */

import { chromium } from 'playwright-core'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_PROFILE = join(HERE, 'profile')
export const DEFAULT_EXECUTABLE = process.env.VZ_BROWSER_EXECUTABLE || chromium.executablePath()
export const SITE = process.env.VZ_SITE || 'https://vse-zakazy.ru'

/** The only documents the browser may be sent to. The «?p=N» form is the permalink redirect of the theme: to be confirmed on the real site. */
export const ALLOWED = Object.freeze([
  /^\/myorders\/(?:(?:order-deleted|storonnie-zakazy|zakazy-na-prodazhe|orders-in-process)\/)?(?:page\/\d{1,4}\/)?$/,
  /^\/product\/[a-z0-9-]+\/$/,
  /^\/account\/$/,
  /^\/$/,
])
const ALLOWED_SEARCH = /^(?:|\?p=\d{1,9})$/

/**
 * Is this page seen through a session? Never one sign alone, and never a cookie or an HTTP 200: a session needs its own
 * mark on the page (the WordPress «logged-in» body class, which this theme does not print, or a logout link — seen
 * 2026-10-28), no login form, and no landing on a login page. A password field alone proves nothing: the cabinet has a
 * change-password form. Anything that does not add up is «ambiguous», which every caller treats as «no session».
 * Runs INSIDE the page (serialised by Playwright): self-contained, returns counts only.
 */
export function pageSignals() {
  const attrs = (el) => [el.getAttribute('name'), el.id, el.getAttribute('class'), el.getAttribute('placeholder'), el.getAttribute('autocomplete'), el.getAttribute('action')].filter(Boolean).join(' ')
  const CHANGE = /new|change|pass1|pass2|confirm|repeat|old|нов|смен|повтор|подтвер/i
  const LOGIN_FIELD = /mail|login|user|phone|логин|почт|телефон/i
  const LOGIN_FORM = /login|signin|sign-in|auth|vhod|вход|войти/i
  const boxes = new Set()
  for (const p of document.querySelectorAll('input[type="password"]')) boxes.add(p.closest('form') ?? p.parentElement?.parentElement ?? document.body)
  let loginForms = 0
  let changeForms = 0
  let otherPasswordForms = 0
  for (const box of boxes) {
    const pw = [...box.querySelectorAll('input[type="password"]')]
    const fields = [...box.querySelectorAll('input:not([type="password"]):not([type="hidden"]):not([type="submit"]):not([type="checkbox"]):not([type="button"])')]
    if (pw.length >= 2 || pw.some((p) => CHANGE.test(attrs(p))) || CHANGE.test(attrs(box))) changeForms++
    else if (fields.some((i) => i.type === 'email' || LOGIN_FIELD.test(attrs(i))) || LOGIN_FORM.test(attrs(box))) loginForms++
    else otherPasswordForms++
  }
  return {
    loggedInClass: document.body?.classList.contains('logged-in') ?? false,
    logoutLinks: document.querySelectorAll('a[href*="logout"]').length,
    passwordFields: document.querySelectorAll('input[type="password"]').length,
    loginForms,
    changeForms,
    otherPasswordForms,
  }
}

const LOGIN_PATH = /^\/(?:wp-login\.php|login|signin|vhod|avtorizaciya|auth)(?:\/|$)/i

/** Where the browser ended up: on a login page, or bounced to the home page from somewhere else. */
export const pathSignals = (path, finalPath) => ({
  finalTemplate: templateOf(finalPath),
  toLoginPage: LOGIN_PATH.test(finalPath),
  bouncedHome: finalPath === '/' && path !== '/',
})

/** @returns {'ok' | 'login_required' | 'ambiguous'} */
export function authState(s) {
  const session = !!s.loggedInClass || s.logoutLinks > 0
  if (s.toLoginPage) return 'login_required'
  if (session) return s.loginForms === 0 && !s.bouncedHome ? 'ok' : 'ambiguous'
  return s.passwordFields > 0 || s.bouncedHome ? 'login_required' : 'ambiguous'
}

export class BrowserBlocked extends Error {
  /** @param {'path'|'limited'|'captcha'|'challenge'|'stopped'|'limit'} kind @param {string} message */
  constructor(kind, message) {
    super(message)
    this.kind = kind
  }
}

/** One page may take this long to read, start to end. */
const READ_TIMEOUT_MS = 45_000
const CAPTCHA = /captcha|recaptcha|hcaptcha|g-recaptcha|smartcaptcha|подтвердите,? что вы не робот|я не робот/i
const CHALLENGE = /cf-challenge|just a moment\.\.\.|checking your browser|ddos-guard|attention required/i

/** The page as it may be written in a log: digits and slugs gone. */
export const templateOf = (path) =>
  String(path)
    .replace(/\?.*$/, '')
    .replace(/^\/product\/[^/]+\/$/, '/product/*/')
    .replace(/\/page\/\d+\//, '/page/N/')

/** May the browser be sent to this URL as a document? */
export function allowedDocument(url, site) {
  let u
  try {
    u = new URL(url)
  } catch {
    return false
  }
  return u.origin === new URL(site).origin && ALLOWED.some((re) => re.test(u.pathname)) && ALLOWED_SEARCH.test(u.search) && !u.hash
}

/**
 * @param {object} [o]
 * @param {string} [o.site]
 * @param {string} [o.profileDir]
 * @param {string} [o.executablePath]
 * @param {boolean} [o.headless]
 * @param {number} [o.paceMs]       Least time between two pages.
 * @param {number} [o.maxPages]     Pages that may be opened per window (a runaway loop cannot hammer the site).
 * @param {number} [o.windowMs]     The window of maxPages: in the long-lived bridge a lifetime cap would refuse every
 *                                  read after the 60th until a restart, so it counts per hour.
 * @param {number} [o.idleCloseMs]  Chromium is closed this long after the last read (0: never), so it does not sit in
 *                                  the bridge's memory or hold the profile (login.sh refuses while it is held).
 * @param {(line: string) => void} [o.log]
 * @param {() => number} [o.now]
 * @param {(ms: number) => Promise<void>} [o.sleep]
 */
export function createVzBrowser({
  site = SITE,
  profileDir = DEFAULT_PROFILE,
  executablePath = DEFAULT_EXECUTABLE,
  headless = true,
  paceMs = 3000,
  maxPages = 60,
  windowMs = 3_600_000,
  idleCloseMs = 300_000,
  log = () => {},
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  let context = null
  let stopped = null
  let lastAt = 0
  let opened = 0
  let windowStart = null
  let inflight = 0
  let idleTimer = null
  let closing = null
  const counters = { blockedRequests: 0, blockedDocuments: 0 }

  async function ensure() {
    if (closing) await closing
    if (context) return context
    mkdirSync(profileDir, { recursive: true, mode: 0o700 })
    chmodSync(profileDir, 0o700)
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath,
      headless,
      // Chromium refuses to start as root with its sandbox on; this is an isolated profile on a single-tenant host.
      chromiumSandbox: false,
      acceptDownloads: false,
      serviceWorkers: 'block',
      locale: 'ru-RU',
      timezoneId: 'Europe/Moscow',
      viewport: { width: 1280, height: 900 },
      args: ['--disable-extensions', '--disable-background-networking', '--no-first-run', '--disable-sync', '--disable-features=Translate'],
    })
    // A page that tries to submit a form or send itself elsewhere is kept where it is: reading never leaves the page, and a
    // refused navigation would otherwise swap the page for the browser's error page.
    await context.addInitScript(() => {
      const stop = (e) => { e.preventDefault(); e.stopImmediatePropagation() }
      document.addEventListener('submit', stop, true)
      HTMLFormElement.prototype.submit = function () {}
      HTMLFormElement.prototype.requestSubmit = function () {}
    })
    const origin = new URL(site).origin
    await context.route('**/*', async (route) => {
      const req = route.request()
      const method = req.method()
      let target
      try {
        target = new URL(req.url())
      } catch {
        counters.blockedRequests++
        return route.abort('blockedbyclient')
      }
      // Nothing that is not a plain read, to nowhere but the site, and a document only where it is allowed.
      if (method !== 'GET' && method !== 'HEAD') {
        counters.blockedRequests++
        return route.abort('blockedbyclient')
      }
      if (target.protocol !== 'about:' && target.protocol !== 'data:' && target.origin !== origin) {
        counters.blockedRequests++
        return route.abort('blockedbyclient')
      }
      if (req.resourceType() === 'document' && req.isNavigationRequest() && target.origin === origin && !allowedDocument(req.url(), site)) {
        counters.blockedDocuments++
        return route.abort('blockedbyclient')
      }
      return route.continue()
    })
    return context
  }

  /** One page, start to end (see `read`). */
  async function readPage(path) {
    if (stopped) throw new BrowserBlocked('stopped', `stopped after ${stopped.kind}; a person must call resume()`)
    const url = new URL(path, site).toString()
    if (!allowedDocument(url, site)) throw new BrowserBlocked('path', `not a page this module may open: ${templateOf(path)}`)
    if (windowStart === null || now() - windowStart >= windowMs) {
      windowStart = now()
      opened = 0
    }
    if (opened >= maxPages) throw new BrowserBlocked('limit', `the ${maxPages}-page limit of the window is reached`)
    const wait = lastAt + paceMs - now()
    if (wait > 0) await sleep(wait)
    lastAt = now()
    opened++
    const ctx = await ensure()
    const page = await ctx.newPage()
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      const status = resp?.status() ?? 0
      if (status === 403 || status === 429) {
        stopped = new BrowserBlocked('limited', `HTTP ${status}`)
        log(`[vz-browser] ${templateOf(path)} → HTTP ${status}: stopped`)
        throw stopped
      }
      // Dynamic content: give scripts a moment, but never wait on the network forever.
      await page.waitForLoadState('load', { timeout: 10_000 }).catch(() => {})
      if (page.url().startsWith('chrome-error:')) throw new Error('the page could not be shown')
      const html = await page.content()
      if (CAPTCHA.test(html) || CHALLENGE.test(html)) {
        stopped = new BrowserBlocked(CAPTCHA.test(html) ? 'captcha' : 'challenge', 'the site asks for proof of a person')
        log(`[vz-browser] ${templateOf(path)} → ${stopped.kind}: stopped`)
        throw stopped
      }
      const finalPath = new URL(page.url()).pathname
      // What the decision rests on — counts and yes/no only, never the page.
      const signals = { ...(await page.evaluate(pageSignals)), ...pathSignals(path, finalPath) }
      const state = authState(signals)
      log(`[vz-browser] ${templateOf(path)} → ${state} HTTP ${status}${templateOf(finalPath) !== templateOf(path) ? ` (redirected to ${templateOf(finalPath)})` : ''}`)
      return { state, status, html: state === 'ok' ? html : '', signals }
    } finally {
      await page.close().catch(() => {})
    }
  }

  /** Closes Chromium; a read that comes meanwhile waits for it and starts a new one. */
  function closeContext() {
    const c = context
    context = null
    if (c) closing = c.close().catch(() => {}).finally(() => { closing = null })
    return closing ?? Promise.resolve()
  }
  function armIdle() {
    clearTimeout(idleTimer)
    if (!(idleCloseMs > 0) || !context) return
    idleTimer = setTimeout(() => { if (inflight === 0) closeContext() }, idleCloseMs)
    idleTimer.unref?.()
  }

  return {
    profileDir,
    /** The context, for the login tooling and the tests only — reading code does not use it. */
    context: ensure,
    counters: () => ({ ...counters, pages: opened, stopped: stopped?.kind ?? null }),

    /** Starts the browser and says what it is. Opens no site page. */
    async status() {
      const ctx = await ensure()
      const version = ctx.browser()?.version() ?? 'unknown'
      return { ok: true, version, headless, profileDir, pages: opened, stopped: stopped?.kind ?? null }
    },

    /**
     * Reads one page. Resolves `{ state: 'ok' | 'login_required' | 'ambiguous', status, html, signals }` (signals: counts only, see authState); throws BrowserBlocked on a path that
     * is not allowed, on a limit, on a CAPTCHA or a challenge, and on every call after one of those. A page that takes
     * longer than READ_TIMEOUT_MS to read is an error, never a hang.
     * @param {string} path  A path (and the permalink query) on the site.
     */
    read(path) {
      let timer
      const cap = new Promise((_, no) => {
        timer = setTimeout(() => no(new Error('the page took too long to read')), READ_TIMEOUT_MS)
      })
      clearTimeout(idleTimer)
      inflight++
      return Promise.race([readPage(path), cap]).finally(() => {
        clearTimeout(timer)
        if (--inflight === 0) armIdle()
      })
    },

    /** A person lifts the stop (after looking at the site). */
    resume() {
      stopped = null
      opened = 0
    },
    async close() {
      clearTimeout(idleTimer)
      await closeContext()
    },
  }
}
