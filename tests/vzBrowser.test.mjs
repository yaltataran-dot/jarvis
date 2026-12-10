import { test as baseTest, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire as __cr } from 'node:module'
// The browser tests need playwright-core (browser/package.json: `npm ci` in browser/). Without it they are skipped, not failed.
const havePlaywright = (() => { try { __cr(new URL('../browser/package.json', import.meta.url))('playwright-core'); return true } catch { return false } })()
const test = havePlaywright ? baseTest : (name, ...rest) => baseTest(name, { skip: 'needs playwright-core (run npm ci in browser/)' }, () => {})
const { BrowserBlocked, allowedDocument, createVzBrowser, templateOf } = havePlaywright ? await import('../browser/vzBrowser.mjs') : {}
const { composeOrch, createBrowserOrch } = havePlaywright ? await import('../browser/orchAdapter.mjs') : {}
const { vzAccount, vzDetail, vzFind, vzSources } = havePlaywright ? await import('../bridge/vseZakazyOrch.mjs') : {}

/**
 * The browser module against a made-up site on 127.0.0.1: the real Chromium and the real code, but nothing real to read.
 * The person, the numbers and the cookie below exist nowhere; the tests look for them where they must not appear.
 */

const COOKIE = 'SECRETCOOKIEVALUE123'
const PERSON = { driver: 'Выдуманов Пётр', client: 'Образцова Анна', phone: '+7 (900) 555-12-34' }

let server, site, requests, mode, dir
const browsers = []
const pairs = (rows, cls) => rows.map(([l, v]) => `<div class="catalog__item_el"><p class="${cls}_name">${l}:</p><p class="${cls}_val">${v}</p></div>`).join('')
const orderHtml = (id) => `<!doctype html><html><body class="logged-in"><div zakaz-id="${id}"><span class="product__card_number">№${id}</span>${pairs([
  ['Откуда', 'Химки, улица Несуществующая, 13'], ['Водитель', PERSON.driver], ['Клиент', PERSON.client], ['Телефон', PERSON.phone],
  ['Дата создания', '29.10.2026 09:12'], ['Принят водителем', '29.10.2026 10:40'], ['Способ оплаты', 'Наличными водителю'],
], 'catalog__item_el')}</div>
<img src="http://tracker.invalid/pixel.png"><form id="f" method="post" action="/delete-order"><input name="x"></form>
<script>fetch('/api/delete', { method: 'POST', body: 'x' }); fetch('/api/get-ok'); document.getElementById('f').submit()</script></body></html>`
const accountHtml = '<!doctype html><html><body class="logged-in">' + pairs([['Баланс', '12 345,50 ₽'], ['Средства в ожидании', '1 000 ₽'], ['Бонусы', '250']], 'account__el') + '</body></html>'
const loginHtml = '<!doctype html><html><body class="page"><form><input type="password" name="p"></form></body></html>'

before(async () => {
  if (!havePlaywright) return
  dir = mkdtempSync(join(tmpdir(), 'vzbr-'))
  server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    requests.push({ method: req.method, path: u.pathname + u.search })
    const authed = (req.headers.cookie ?? '').includes(`sid=${COOKIE}`)
    const html = (code, body, extra = {}) => (res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', ...extra }), res.end(body))
    if (mode === '429') return html(429, 'Too Many Requests')
    if (mode === 'captcha') return html(200, '<html><body class="logged-in"><div class="g-recaptcha"></div></body></html>')
    if (!authed) return html(200, loginHtml)
    const redirect = /^\?p=(\d+)$/.exec(u.search)
    if (u.pathname === '/' && redirect) return html(302, '', { location: `/product/vydumannyj-${redirect[1]}/` })
    const m = /^\/product\/[a-z0-9-]+-(\d+)\/$/.exec(u.pathname)
    if (m) return html(200, orderHtml(m[1]))
    if (u.pathname === '/account/') return html(200, accountHtml)
    if (u.pathname === '/myorders/') return html(200, '<html><body class="logged-in">list</body></html>')
    html(200, '<html><body class="logged-in">other</body></html>')
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  site = `http://127.0.0.1:${server.address().port}`
})
after(async () => {
  if (!havePlaywright) return
  await Promise.all(browsers.map((b) => b.close().catch(() => {})))
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

let n = 0
async function make(o = {}) {
  requests = []
  mode = 'ok'
  const lines = []
  const vb = createVzBrowser({ site, profileDir: join(dir, `p${n++}`), paceMs: 0, log: (l) => lines.push(l), ...o })
  browsers.push(vb)
  const ctx = await vb.context()
  await ctx.addCookies([{ name: 'sid', value: COOKIE, url: site }])
  return { vb, lines }
}
const listening = () => execFileSync('ss', ['-ltnpH'], { encoding: 'utf8' }).split('\n').filter((l) => /chrome/.test(l))

test('the browser starts, is a Chromium, keeps a private profile and opens no port', async () => {
  const { vb } = await make()
  const s = await vb.status()
  assert.match(s.version, /^14\d\./)
  assert.equal(statSync(vb.profileDir).mode & 0o777, 0o700)
  assert.deepEqual(listening(), [], 'no listening socket of any chrome process')
  assert.equal(requests.length, 0, 'status() opens no page')
  await vb.close()
})

test('an order page is read through the permalink redirect and parsed by the prepared parser', async () => {
  const { vb, lines } = await make()
  const r = await vb.read('/?p=27504')
  assert.equal(r.state, 'ok')
  const orch = createBrowserOrch({ browser: vb, env: { JARVIS_VZ_BROWSER: '1' } })
  const a = await orch.call('GET', '/vz/order/27504/detail')
  assert.equal(a.ok, true)
  assert.deepEqual(a.body.record, { orderId: '27504', driverName: PERSON.driver, clientName: PERSON.client, phone: null, createdAt: '2026-10-29T09:12', takenAt: '2026-10-29T10:40', paymentMethod: 'Наличными водителю', fetchedAt: a.body.record.fetchedAt })
  assert.ok(!JSON.stringify(a).includes('555-12-34'))
  assert.ok(requests.some((q) => q.path === '/product/vydumannyj-27504/'), 'followed the redirect to the order page')
  const log = lines.join('\n')
  for (const secret of [COOKIE, PERSON.driver, PERSON.client, '555', 'Несуществующая', '27504']) assert.ok(!log.includes(secret), `log has ${secret}`)
  assert.match(log, /\/\?p=|\/product\/\*\//)
  await vb.close()
})

test('read-only: a script posting, a form submitting and a third-party image all fail; a plain GET passes', async () => {
  const { vb } = await make()
  const r = await vb.read('/product/vydumannyj-1/')
  assert.equal(r.state, 'ok', 'the page itself was read')
  await new Promise((ok) => setTimeout(ok, 500))
  assert.deepEqual(requests.filter((q) => q.method !== 'GET'), [], 'no POST reached the site')
  assert.ok(requests.some((q) => q.path === '/api/get-ok'), 'a GET from the page is allowed')
  assert.ok(!requests.some((q) => q.path === '/delete-order'), 'the form did not submit')
  assert.ok(vb.counters().blockedRequests >= 2, 'the POST and the third-party image were stopped')
})

test('a page that sends the browser to a page that is not allowed is stopped, not followed', async () => {
  const { vb } = await make()
  const seenBefore = requests.length
  // The made-up site answers /product/redirect-9/ with a script that moves the page to /delete-order.
  const ctx = await vb.context()
  await ctx.route('**/product/redirect-9/', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body class="logged-in"><script>location.href = "/delete-order"</script></body></html>' }))
  await assert.rejects(() => vb.read('/product/redirect-9/'), /could not be shown|took too long/)
  assert.ok(!requests.slice(seenBefore).some((q) => q.path === '/delete-order'), 'the forbidden page was never requested')
  assert.ok(vb.counters().blockedDocuments >= 1)
})

test('only the allowed pages: anything else is refused before any request is made', async () => {
  const { vb } = await make()
  for (const bad of ['/wp-admin/', '/account/settings/', '/myorders/?delete=1', '/product/x/#frag', 'https://evil.invalid/', '/logout/', '/administrirovanie/calc/']) {
    await assert.rejects(() => vb.read(bad), (e) => e instanceof BrowserBlocked && e.kind === 'path', bad)
  }
  assert.equal(requests.length, 0)
  assert.equal(allowedDocument(`${site}/account/`, site), true)
  assert.equal(allowedDocument(`${site}/?p=12`, site), true)
  assert.equal(allowedDocument(`${site}/?p=12&x=1`, site), false)
  assert.equal(templateOf('/product/some-slug-27504/?x=1'), '/product/*/')
  await vb.close()
})

test('no session: login_required, with nothing of the page returned', async () => {
  requests = []
  mode = 'ok'
  const vb = createVzBrowser({ site, profileDir: join(dir, `p${n++}`), paceMs: 0 })
  browsers.push(vb)
  const r = await vb.read('/account/')
  assert.deepEqual([r.state, r.html], ['login_required', ''])
  const orch = createBrowserOrch({ browser: vb, env: { JARVIS_VZ_BROWSER: '1' } })
  const a = await orch.call('GET', '/vz/account')
  assert.equal(a.ok, false)
  assert.equal(a.body.kind, 'login_required')
  await vb.close()
})

test('429 and a CAPTCHA stop everything; nothing is retried and nothing goes round it, until a person resumes', async () => {
  for (const [m, kind] of [['429', 'limited'], ['captcha', 'captcha']]) {
    const { vb, lines } = await make()
    mode = m
    await assert.rejects(() => vb.read('/myorders/'), (e) => e.kind === kind)
    const after = requests.length
    mode = 'ok'
    await assert.rejects(() => vb.read('/account/'), (e) => e.kind === 'stopped')
    assert.equal(requests.length, after, 'no request after the stop')
    assert.ok(lines.some((l) => /stopped/.test(l)))
    vb.resume()
    assert.equal((await vb.read('/account/')).state, 'ok')
    await vb.close()
  }
})

test('pace and limit: a pause between pages, and a run that cannot go on for ever', async () => {
  const { vb } = await make({ paceMs: 400, maxPages: 3 })
  const t0 = Date.now()
  await vb.read('/account/')
  await vb.read('/account/')
  assert.ok(Date.now() - t0 >= 380, 'the second page waited')
  await vb.read('/account/')
  await assert.rejects(() => vb.read('/account/'), (e) => e.kind === 'limit')
  await vb.close()
})

test('the tools work on the browser source: order details, cabinet figures, no search, and a probe that loads nothing', async () => {
  const { vb } = await make()
  const orch = composeOrch({ call: async () => ({ ok: true, status: 200, body: { orders: [{ id: '1' }], total: 1, truncated: false, updatedAt: '2026-10-28T09:00:00.000Z', stale: false, complete: true } }) }, createBrowserOrch({ browser: vb, env: { JARVIS_VZ_BROWSER: '1' } }))
  const d = await vzDetail(orch, { id: '27504' })
  assert.match(d.content[0].text, /Выдуманов Пётр/)
  assert.doesNotMatch(d.content[0].text, /1234/, 'no phone, not even its tail')
  assert.doesNotMatch(d.content[0].text, /555-12-34/)
  const a = await vzAccount(orch)
  assert.match(a.content[0].text, /"balanceRub": 12345.5/)
  assert.match(a.content[0].text, /"pendingRub": 1000/)
  const f = await vzFind(orch, { driver: 'Выдуманов' })
  assert.equal(f.isError, true)
  assert.match(f.content[0].text, /через браузер невозможен/)
  const before = requests.length
  const src = JSON.parse((await vzSources(orch)).content[0].text)
  assert.equal(requests.length, before, 'vz_sources only probes: no page is opened')
  assert.equal(src.categories.find((c) => c.category === 'driver').available, true)
  assert.equal(src.categories.find((c) => c.category === 'income').available, false)
  await vb.close()
})

test('off unless JARVIS_VZ_BROWSER=1: no page is opened', async () => {
  const { vb } = await make()
  const orch = createBrowserOrch({ browser: vb, env: {} })
  const r = await orch.call('GET', '/vz/order/1/detail')
  assert.equal(r.body.enabled, false)
  assert.equal(requests.length, 0)
  assert.equal((await orch.call('GET', '/vz/stats')).status, 404, 'not its route')
  await vb.close()
})

const upstream = process.env.JARVIS_BROWSER_UPSTREAM
test('the vendored parsers match the upstream implementations', { skip: !upstream }, () => {
  const sanitise = (s) => s.replace(/^[^\n]*VZ_IMPLEMENTATION_PLAN\.md[^\n]*$/gm, '')
  for (const f of ['vseZakazyDetailParse', 'vseZakazyAccountParse', 'vseZakazyFinance']) {
    const a = readFileSync(new URL(`../browser/lib/${f}.mjs`, import.meta.url), 'utf8')
    const b = readFileSync(join(upstream, `server/${f}.mjs`), 'utf8')
    assert.equal(sanitise(a), sanitise(b), `${f} differs from the original`)
  }
})

test('inspect.mjs shows labels and the shape of values, never a value', async () => {
  const { describePage, shapeOf } = await import('../browser/inspect.mjs')
  assert.equal(shapeOf('+7 (900) 555-12-34'), '+9 (999) 999-99-99')
  assert.equal(shapeOf('Выдуманов Пётр'), 'Aaaaaaaaa Aaaa')
  const d = describePage(orderHtml(27504))
  const out = JSON.stringify(d)
  for (const secret of [PERSON.driver, PERSON.client, '555', 'Несуществующая', '12 345']) assert.ok(!out.includes(secret), `inspect printed ${secret}`)
  assert.ok(d.known.some((k) => k.label === 'телефон' && k.shape === '+9 (999) 999-99-99'))
  assert.ok(d.unknownLabels.includes('откуда'))
  assert.equal(d.hasOrderId, true)
})

test('login.mjs starts nothing when its port is busy', async () => {
  const { spawnSync } = await import('node:child_process')
  const net = await import('node:net')
  const blocker = net.createServer()
  await new Promise((ok) => blocker.listen(0, '127.0.0.1', ok))
  const port = blocker.address().port
  const prof = join(dir, 'login-profile')
  const r = spawnSync(process.execPath, [new URL('../browser/login.mjs', import.meta.url).pathname, '--port', String(port), '--profile', prof, '--site', site, '--minutes', '0.05'], { encoding: 'utf8', timeout: 20_000 })
  blocker.close()
  assert.equal(r.status, 3)
  assert.match(r.stderr, /not free: nothing was started/)
  assert.equal(statSync(join(dir)).isDirectory(), true)
  assert.throws(() => statSync(prof), /ENOENT/, 'no profile was created')
})

// ── the long-lived bridge: a cap per window, not per life; Chromium closed when idle ──
const profileProcs = (p) => execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(`--user-data-dir=${p}`)).length

test('the page cap counts per window, so a long-lived bridge is not locked out until a restart', async () => {
  const { vb } = await make({ paceMs: 0, maxPages: 1, windowMs: 700 })
  assert.equal((await vb.read('/account/')).state, 'ok')
  await assert.rejects(() => vb.read('/account/'), (e) => e.kind === 'limit')
  await new Promise((r) => setTimeout(r, 800))
  assert.equal((await vb.read('/account/')).state, 'ok', 'a new window opens again')
  await vb.close()
})

test('Chromium is closed after the idle time and started again for the next read', async () => {
  const { vb } = await make({ paceMs: 0, idleCloseMs: 300 })
  await vb.read('/account/')
  assert.ok(profileProcs(vb.profileDir) > 0, 'running while in use')
  const until = Date.now() + 8000
  while (profileProcs(vb.profileDir) > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 200))
  assert.equal(profileProcs(vb.profileDir), 0, 'closed when idle: the profile is free')
  const r = await vb.read('/account/')
  assert.ok(['ok', 'login_required'].includes(r.state), 'the next read starts a new browser')
  assert.ok(profileProcs(vb.profileDir) > 0)
  await vb.close()
  assert.equal(profileProcs(vb.profileDir), 0)
})
