import { test as baseTest, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// playwright-core lives in browser/node_modules, as for the modules under test.
import { createRequire as __cr } from 'node:module'
// The browser tests need playwright-core (browser/package.json: `npm ci` in browser/). Without it they are skipped, not failed.
const havePlaywright = (() => { try { __cr(new URL('../browser/package.json', import.meta.url))('playwright-core'); return true } catch { return false } })()
const test = havePlaywright ? baseTest : (name, ...rest) => baseTest(name, { skip: 'needs playwright-core (run npm ci in browser/)' }, () => {})
const { DEFAULT_EXECUTABLE, authState, pageSignals, pathSignals } = havePlaywright ? await import('../browser/vzBrowser.mjs') : {}
const { describePage, safeError, safeLabel } = havePlaywright ? await import('../browser/inspect.mjs') : {}
const { skeletonOf } = havePlaywright ? await import('../browser/structure.mjs') : {}
const { chromium } = havePlaywright ? createRequire(new URL('../browser/package.json', import.meta.url))('playwright-core') : {}

/**
 * The session detector and the masking of inspect.mjs / structure.mjs on made-up pages. Everything personal below is
 * invented and planted on purpose: the tests look for it where it must not appear.
 */

const SECRETS = ['Выдуманов', 'Пётр', 'Образцова', 'Анна', '9005551234', '555-12-34', '555', '12 345', '12345', '8 750', '8750', 'Несуществующая',
  'nesushchestvuyushchaya', 'TOKENabc987', 'SECRETCOOKIE', 'hiddenvalue42', 'anna@example.invalid', 'example', '31337', 'userid', 'Химки']
const leaks = (out) => SECRETS.filter((s) => out.toLowerCase().includes(s.toLowerCase()))

const LOGOUT = '<a href="/wp-login.php?action=logout&_wpnonce=TOKENabc987">Выйти</a>'
const PAGES = {
  cabinetChangePassword: `<body><header>${LOGOUT}</header><form class="account-form"><input type="password" name="pass_new"><input type="password" name="pass_repeat"></form></body>`,
  cabinetOddPasswordField: `<body><header>${LOGOUT}</header><div class="profile"><input type="password" name="pwd"></div></body>`,
  loginPage: '<body><form class="login-form"><input type="text" name="mail"><input type="password" name="pass"><button>Войти</button></form></body>',
  expiredSession: '<body><p>Сессия истекла, войдите снова</p><form id="auth"><input type="email" name="e"><input type="password" name="p"></form></body>',
  loggedInClassOnly: '<body class="logged-in home"><p>кабинет</p></body>',
  logoutAndLoginForm: `<body>${LOGOUT}<form class="login"><input name="mail"><input type="password" name="pass"></form></body>`,
  nothingAtAll: '<body><p>Страница</p></body>',
}

let browser, page
before(async () => {
  if (!havePlaywright) return
  browser = await chromium.launch({ executablePath: DEFAULT_EXECUTABLE, headless: true, chromiumSandbox: false })
  const ctx = await browser.newContext({ javaScriptEnabled: true })
  await ctx.route('**/*', (r) => r.abort('blockedbyclient'))
  page = await ctx.newPage()
})
after(async () => browser?.close())
const signalsOf = async (html, path = '/account/', finalPath = '/account/') => {
  await page.setContent(`<!doctype html><html>${html}</html>`)
  return { ...(await page.evaluate(pageSignals)), ...pathSignals(path, finalPath) }
}

test('detector: a cabinet with a change-password form is a session', async () => {
  const s = await signalsOf(PAGES.cabinetChangePassword)
  assert.deepEqual([s.passwordFields, s.changeForms, s.loginForms, s.logoutLinks], [2, 1, 0, 1])
  assert.equal(authState(s), 'ok')
  assert.equal(authState(await signalsOf(PAGES.cabinetOddPasswordField)), 'ok', 'a lone password field with a logout link is not a login form')
  assert.equal(authState(await signalsOf(PAGES.loggedInClassOnly)), 'ok')
})

test('detector: a real login page and an expired session are login_required', async () => {
  const l = await signalsOf(PAGES.loginPage)
  assert.deepEqual([l.loginForms, l.logoutLinks], [1, 0])
  assert.equal(authState(l), 'login_required')
  assert.equal(authState(await signalsOf(PAGES.expiredSession)), 'login_required')
  assert.equal(authState(await signalsOf(PAGES.nothingAtAll, '/account/', '/wp-login.php')), 'login_required', 'sent to the login page')
  assert.equal(authState(await signalsOf(PAGES.nothingAtAll, '/account/', '/')), 'login_required', 'bounced home')
  assert.equal(authState(await signalsOf(PAGES.cabinetChangePassword, '/account/', '/wp-login.php')), 'login_required', 'a login page wins over any mark')
})

test('detector: what does not add up is ambiguous, never ok', async () => {
  assert.equal(authState(await signalsOf(PAGES.logoutAndLoginForm)), 'ambiguous')
  assert.equal(authState(await signalsOf(PAGES.nothingAtAll)), 'ambiguous', 'HTTP 200 and no marks is not a session')
  assert.equal(authState(await signalsOf(PAGES.cabinetChangePassword, '/?p=12', '/')), 'ambiguous', 'a mark but bounced home')
  assert.equal(authState({ loggedInClass: false, logoutLinks: 0, passwordFields: 0, loginForms: 0, bouncedHome: false, toLoginPage: false }), 'ambiguous')
})

const PLANTED = `<!doctype html><html><body class="logged-in single-product postid-31337 product-khimki-ulitsa-nesushchestvuyushchaya userid-77">
<header>${LOGOUT}</header>
<div class="product__card" zakaz-id="27781" id="order-31337"><span class="product__card_number">№27781</span>
<p class="x_name">Клиент:</p><p class="x_val">Образцова Анна</p>
<p class="x_name">Телефон:</p><p class="x_val">+7 (900) 555-12-34</p>
<p class="x_name">Цена:</p><p class="x_val">12 345 ₽ / 15 %</p>
<p class="x_name">Откуда:</p><p class="x_val">Химки, улица Несуществующая, 13</p>
<p class="client_name">Выдуманов Пётр</p><p class="client_val">8 750</p>
<a href="/product/khimki-ulitsa-nesushchestvuyushchaya-27781/">Химки — Несуществующая</a>
<div class="product__col_el"><p class="product__col_title">Имя клиента</p><p class="product__col_text">Образцова Анна</p></div>
<div class="product__col_el"><p class="product__col_title">+7 900 555-12-34</p><p class="product__col_title">anna@example.invalid</p></div>
<a class="sidebar__user_name" href="/account/">Выдуманов Пётр</a>
<dl><dt>anna@example.invalid</dt><dd>x</dd><dt>Статус</dt><dd>Завершен</dd></dl>
<form method="post" class="orderUpdate"><input type="hidden" name="csrf" value="hiddenvalue42"><input name="orderTel" value="+7 900 555 12 34"><textarea name="orderComment">Несуществующая 13</textarea></form>
<div>sid=SECRETCOOKIE; token=TOKENabc987</div>
<script>localStorage.setItem('k','TOKENabc987'); document.cookie='sid=SECRETCOOKIE'</script>
</div></body></html>`

test('structure.mjs: the skeleton carries labels and kinds, no planted secret', async () => {
  const { lines } = await skeletonOf(PLANTED, '27781')
  const out = lines.join('\n')
  assert.deepEqual(leaks(out), [])
  assert.match(out, /"Телефон:"/)
  assert.match(out, / phone/)
  assert.match(out, / money\/percent/)
  assert.match(out, /№=match/)
  assert.match(out, /\[zakaz-id=match\]/)
  assert.match(out, /\[href:logout\]/)
  assert.match(out, /\[href:order\]/)
  assert.match(out, /input\[type=hidden\]\[name=csrf\]\[has-value\]/)
  assert.match(out, /"Статус"/)
  assert.match(out, /p\.product__col_title "Имя клиента"/, 'a field-label element is printed')
  assert.match(out, /a\.sidebar__user_name\[href:site\] text\(2w\)/, 'a …_name element is not')
  const other = (await skeletonOf(PLANTED, '99999')).lines.join('\n')
  assert.match(other, /№=other/)
  assert.doesNotMatch(other, /27781/)
})

test('inspect.mjs: labels and shapes only, no planted secret; errors carry no URL or number', () => {
  const out = JSON.stringify(describePage(PLANTED, '27781'))
  assert.deepEqual(leaks(out), [])
  assert.equal(safeLabel('Выдуманов Пётр'), '~Aaaaaaaaa Aaaa')
  const e = JSON.stringify(safeError(new Error('page.goto: net::ERR_ABORTED at https://vse-zakazy.ru/product/khimki-ulitsa-nesushchestvuyushchaya-27781/?p=27781 Образцова\n call log: TOKENabc987')))
  assert.deepEqual(leaks(e), [])
  assert.doesNotMatch(e, /27781|vse-zakazy|TOKEN/)
})

// The real layout (from structure.mjs, 2026-10-28) with invented values.
const el = (t, v) => `<div class="product__col_el"><p class="product__col_title">${t}</p><p class="product__col_text">${v}</p></div>`
const col = (title, rows) => `<div class="product__col"><div class="page__subtitle product__col_name">${title}</div><div class="product__col_grid">${rows.join('')}</div></div>`
const realCard = (no, extra = '') => `<!doctype html><html><body><header>${LOGOUT}</header><div class="sidebar__user_text"><a class="sidebar__user_name" href="/account/">Выдуманов Пётр</a></div>
<div class="product__top"><div class="product__status"><p>Статус:</p><span class="done">Завершен</span></div></div>
<div class="product__info_wrapper"><div class="product__info_content active"><div class="product__info">
${col('Общая информация', [el('Откуда', 'Химки, улица Несуществующая, 13'), el('Куда', 'Шереметьево'), el('Тариф', 'Стандарт'), el('Дата', '25.10.2026 14:30'), el('Стоимость<br>заказа', '8 750 ₽'), el('Коммисия диспетчера', '15 %'), el('Способ оплаты', 'Наличные')])}
${col('Информация о клиенте', [el('Откуда забрать', 'Несуществующая 13'), el('Номер телефона', '+7 (900) 555-12-34'), el('ФИО клиента', 'Образцова Анна'), el('Количество человек', '2'), el('Количество багажа', '1')])}
${col('Информация о водителе', [el('ФИО', 'Выдуманов Пётр'), el('Номер телефона', '+7 (900) 111-22-33'), el('Марка авто', 'Лада'), el('Модель авто', 'Веста'), el('Гос. номер', 'А123ВС777'), el('Цвет авто', 'Белый')])}
${col('Другое', [el('Номер заказа', `№${no}`), el('Источник', 'https://example.invalid/x'), el('Комментарий', 'TOKENabc987'), el('utm_content', '79005551234')])}${extra}
</div></div><div class="product__info_content"><form id="orderUpdate">${col('Другое', [el('Номер заказа', '№99999')])}${col('Общая информация', [el('Тариф', 'Бизнес')])}<input name="order-tel" value="+7 900 555 12 34"></form></div></div></body></html>`
const realAccount = (second = '12 345,50 ₽') => `<!doctype html><html><body>${LOGOUT}<div class="sidebar__header_balance"><table><tbody>
<tr><td>Баланс:</td><td>12 345,50 ₽</td></tr><tr><td>В ожидании:</td><td>1 000 ₽</td></tr><tr><td>Бонусов</td><td>250 ₽</td></tr></tbody></table></div>
<div class="user__mininfo"><div class="user__name">Выдуманов Пётр</div></div><div class="user__balance"><div class="user__balance_info"><p>Баланс:</p><p><span>${second}</span></p></div></div>
<form id="userUpdate"><input type="text" name="fio" value="Выдуманов Пётр"><input type="tel" name="tel" value="+79005551234"><input type="password" name="a"><input type="password" name="b"></form></body></html>`

test('vzPageParse: the real order layout gives its fields from their own section; the edit tab is never read', async () => {
  const { parseCard } = await import('../browser/vzPageParse.mjs')
  const r = parseCard(realCard('27781'), { orderId: '27781', hash: (t) => `h(${t.length})` })
  assert.deepEqual(
    { ...r, found: undefined },
    { orderId: '27781', status: 'Завершен', tariff: 'Стандарт', tripAt: '2026-10-25T14:30', priceKopecks: 875000, commissionPct: 15, paymentMethod: 'Наличные', clientName: 'Образцова Анна',
      clientPhoneLast4: '1234', clientPhoneKey: 'h(10)', passengers: 2, bags: 1, driverName: 'Выдуманов Пётр', carMake: 'Лада', carModel: 'Веста', carColor: 'Белый', ambiguous: [], found: undefined },
  )
  for (const k of Object.keys(r)) assert.ok(!/Несуществующая|Шереметьево|А123ВС777|111-22-33|TOKEN|example\.invalid|79005551234/.test(JSON.stringify(r[k])), `${k} carries what is not extracted`)
  assert.equal(parseCard(realCard('27781'), { orderId: '27782' }), null, 'another order number: nothing')
  assert.equal(parseCard('<html><body><p>Номер заказа</p></body></html>'), null, 'not the theme layout: nothing')
  const twice = parseCard(realCard('27781', col('Общая информация', [el('Тариф', 'Комфорт')])), { orderId: '27781' })
  assert.equal(twice.tariff, null)
  assert.deepEqual(twice.ambiguous, ['tariff'])
})

test('vzPageParse: the cabinet figures, the balance checked against its second copy', async () => {
  const { parseAccount } = await import('../browser/vzPageParse.mjs')
  assert.deepEqual(parseAccount(realAccount()), { balanceKopecks: 1234550, pendingKopecks: 100000, bonusKopecks: 25000, found: ['balanceKopecks', 'pendingKopecks', 'bonusKopecks'], ambiguous: [] })
  const off = parseAccount(realAccount('99 ₽'))
  assert.equal(off.balanceKopecks, null)
  assert.deepEqual(off.ambiguous, ['balanceKopecks'])
})

test('inspect.mjs parsedShapes on the real layout: field names and shapes, no planted secret', async () => {
  const { parsedShapes } = await import('../browser/inspect.mjs')
  const c = parsedShapes(realCard('27781'), { expectId: '27781' })
  const a = parsedShapes(realAccount(), { account: true })
  const out = JSON.stringify([c, a])
  assert.deepEqual(leaks(out), [])
  assert.doesNotMatch(out, /27781|1234|875000|Лада|Веста|Белый|Завершен|Наличные/)
  assert.equal(c.shapes.clientPhoneLast4, '9999')
  assert.equal(c.shapes.priceKopecks, 'number')
  assert.deepEqual(c.missing, ['clientPhoneKey'])
  assert.deepEqual(parsedShapes(realCard('27781'), { expectId: '1' }), { recognised: false })
})

// orchAdapter on the real layout: a made-up browser (no Chromium, no network) and the bridge's own tools on top.
const fakeBrowser = (pages) => {
  const asked = []
  return { asked, read: async (path) => (asked.push(path), pages[path] ?? { state: 'login_required', html: '' }) }
}
const okPage = (html) => ({ state: 'ok', html })
const ON = { JARVIS_VZ_BROWSER: '1' }
const NOT_EXTRACTED = /Несуществующая|Шереметьево|А123ВС777|111-22-33|2233|TOKEN|example\.invalid|79005551234|555-12-34|Лада|Веста|875000|8 750/

test('orchAdapter: the real card answers in the old shape, client and driver apart, phone as its client tail', async () => {
  const { createBrowserOrch } = await import('../browser/orchAdapter.mjs')
  const { vzDetail } = await import('../bridge/vseZakazyOrch.mjs')
  const b = fakeBrowser({ '/?p=27781': okPage(realCard('27781')) })
  const orch = createBrowserOrch({ browser: b, env: ON, now: () => Date.parse('2026-10-28T15:00:00Z') })
  const r = await orch.call('GET', '/vz/order/27781/detail')
  assert.equal(r.ok, true)
  assert.deepEqual(r.body.record, { orderId: '27781', driverName: 'Выдуманов Пётр', clientName: 'Образцова Анна', phone: null, createdAt: null, takenAt: null, paymentMethod: 'Наличные', fetchedAt: '2026-10-28T15:00:00.000Z' })
  assert.doesNotMatch(JSON.stringify(r), NOT_EXTRACTED)
  const t = (await vzDetail(orch, { id: '27781' })).content[0].text
  assert.match(t, /Образцова Анна/, 'the bridge whitelist lets the record through')
  assert.doesNotMatch(t, /1234/, 'no phone, not even its tail')
  assert.doesNotMatch(t, NOT_EXTRACTED)
})

test('orchAdapter: another number on a real card is refused, never passed to the old parser; a missing section is null', async () => {
  const { createBrowserOrch } = await import('../browser/orchAdapter.mjs')
  const orch = createBrowserOrch({ browser: fakeBrowser({ '/?p=27782': okPage(realCard('27781')) }), env: ON })
  const r = await orch.call('GET', '/vz/order/27782/detail')
  assert.deepEqual([r.ok, r.status, r.body.kind], [false, 404, 'not_stored'])
  const noDriver = realCard('27781').replace(/<div class="product__col"><div class="page__subtitle product__col_name">Информация о водителе<\/div>[\s\S]*?<\/p><\/div><\/div><\/div>/, '')
  assert.ok(!noDriver.includes('Информация о водителе'))
  const r2 = await createBrowserOrch({ browser: fakeBrowser({ '/?p=27781': okPage(noDriver) }), env: ON }).call('GET', '/vz/order/27781/detail')
  assert.equal(r2.body.record.driverName, null)
  assert.equal(r2.body.record.clientName, 'Образцова Анна', 'the client section is not taken for the driver')
  const twice = realCard('27781', col('Информация о клиенте', [el('ФИО клиента', 'Другая Персона')]))
  const r3 = await createBrowserOrch({ browser: fakeBrowser({ '/?p=27781': okPage(twice) }), env: ON }).call('GET', '/vz/order/27781/detail')
  assert.equal(r3.body.record.clientName, null, 'two different clients: none')
})

test('orchAdapter: the real cabinet, an ambiguous balance, no session and an unclear session', async () => {
  const { createBrowserOrch } = await import('../browser/orchAdapter.mjs')
  const { vzAccount } = await import('../bridge/vseZakazyOrch.mjs')
  const orch = createBrowserOrch({ browser: fakeBrowser({ '/account/': okPage(realAccount()) }), env: ON })
  const a = await vzAccount(orch)
  assert.match(a.content[0].text, /"balanceRub": 12345.5/)
  assert.match(a.content[0].text, /"pendingRub": 1000/)
  assert.match(a.content[0].text, /"bonusRub": 250/)
  assert.doesNotMatch(a.content[0].text, /Выдуманов|79005551234/)
  const off = await createBrowserOrch({ browser: fakeBrowser({ '/account/': okPage(realAccount('99 ₽')) }), env: ON }).call('GET', '/vz/account')
  assert.deepEqual([off.body.account.balanceRub, off.body.account.pendingRub], [null, 1000])
  const none = await createBrowserOrch({ browser: fakeBrowser({}), env: ON }).call('GET', '/vz/account')
  assert.deepEqual([none.status, none.body.kind], [409, 'login_required'])
  const unclear = await createBrowserOrch({ browser: fakeBrowser({ '/?p=1': { state: 'ambiguous', html: '' } }), env: ON }).call('GET', '/vz/order/1/detail')
  assert.deepEqual([unclear.status, unclear.body.kind], [409, 'auth_ambiguous'])
  const b = fakeBrowser({ '/account/': okPage(realAccount()) })
  assert.equal((await createBrowserOrch({ browser: b, env: {} }).call('GET', '/vz/account')).body.enabled, false)
  assert.equal(b.asked.length, 0, 'off: nothing is read')
})

test('composeOrch: only the three page routes go to the browser; every other route stays on the panel', async () => {
  const { composeOrch, createBrowserOrch } = await import('../browser/orchAdapter.mjs')
  const panelPaths = []
  const panel = { call: async (m, p) => (panelPaths.push(p), { ok: true, status: 200, body: { from: 'panel' } }) }
  const b = fakeBrowser({ '/account/': okPage(realAccount()), '/?p=27781': okPage(realCard('27781')) })
  const orch = composeOrch(panel, createBrowserOrch({ browser: b, env: ON }))
  for (const p of ['/vz/stats', '/vz/orders?limit=5', '/vz/meta', '/vz/count', '/vz/accounts', '/vz/order/27781']) assert.equal((await orch.call('GET', p)).body.from, 'panel', p)
  assert.equal(b.asked.length, 0, 'none of them touched the browser')
  await orch.call('GET', '/vz/account')
  await orch.call('GET', '/vz/order/27781/detail')
  assert.equal((await orch.call('GET', '/vz/details?driver=x')).body.kind, 'not_supported')
  assert.deepEqual(b.asked, ['/account/', '/?p=27781'])
  assert.equal(panelPaths.length, 6)
  assert.equal((await orch.call('POST', '/vz/account')).status, 404, 'only GET')
})

test('orchAdapter: a stop of the browser gives its own safe message; an unexpected error carries nothing of the page', async () => {
  const { createBrowserOrch } = await import('../browser/orchAdapter.mjs')
  const { BrowserBlocked } = await import('../browser/vzBrowser.mjs')
  const throwing = (e) => ({ read: async () => { throw e } })
  const lim = await createBrowserOrch({ browser: throwing(new BrowserBlocked('limit', 'x')), env: ON }).call('GET', '/vz/account')
  assert.deepEqual([lim.status, lim.body.kind], [429, 'limit'])
  assert.match(lim.body.error, /предел чтений страниц за час/)
  const cap = await createBrowserOrch({ browser: throwing(new BrowserBlocked('captcha', 'x')), env: ON }).call('GET', '/vz/account')
  assert.match(cap.body.error, /Сайт попросил остановиться/)
  const odd = await createBrowserOrch({ browser: throwing(new Error('boom at https://vse-zakazy.ru/product/khimki-ulitsa-27781/ Образцова Анна +7 900 555-12-34')), env: ON }).call('GET', '/vz/order/27781/detail')
  assert.deepEqual(odd, { ok: false, status: 0, error: 'failed' })
})
