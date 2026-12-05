// One Instagram banner of Yug-Transfer, 1080×1350, in the approved layout (render.mjs / brand.html of 01.12.2026): the
// background photo, the original logo, the headline and its orange plate, the subtitle, four benefits with icons, the call to
// action, the contacts. The texts come from a checked copy (copy.json); the logo, contacts, colours and places do not change.
// Every text is fitted: the font shrinks down to a floor to fit its width and line count; anything that still does not fit,
// overlaps another block or leaves the canvas is a failure (exit 2) — the hub then does not use the banner.
//   node banner.mjs <copy.json> <background image> <out.png>
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const HERE = dirname(fileURLToPath(import.meta.url))
const require = createRequire(process.env.BRAND_PLAYWRIGHT_MANIFEST || new URL('../../browser/package.json', import.meta.url))
const { chromium } = require('playwright-core')
const CHROME = process.env.BRAND_CHROME || chromium.executablePath()
const LOGO = process.env.BRAND_LOGO || join(HERE, 'ug-transfer-logo.png')
const [, , COPY, BG, OUT] = process.argv
const copy = JSON.parse(readFileSync(COPY, 'utf8'))
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const img = (f, type) => `data:${type};base64,${readFileSync(f).toString('base64')}`
const bgType = /\.png$/i.test(BG) ? 'image/png' : 'image/jpeg'
const ORANGE = '#f28a1c'
const icon = {
  clock: '<circle cx="24" cy="24" r="15" fill="none" stroke="#fff" stroke-width="3.2"/><path d="M24 15v10l7 4" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round"/>',
  bag: '<rect x="13" y="17" width="22" height="22" rx="4" fill="none" stroke="#fff" stroke-width="3.2"/><path d="M19 17v-5h10v5M20 23v10M28 23v10M17 39v3M31 39v3" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round"/>',
  car: '<path d="M10 30l3-9c1-3 3-4 6-4h10c3 0 5 1 6 4l3 9v7h-4v-3H14v3h-4z" fill="none" stroke="#fff" stroke-width="3.2" stroke-linejoin="round"/><circle cx="17" cy="30" r="2.4" fill="#fff"/><circle cx="31" cy="30" r="2.4" fill="#fff"/>',
  pin: '<path d="M24 40s-11-11-11-19a11 11 0 0 1 22 0c0 8-11 19-11 19z" fill="none" stroke="#fff" stroke-width="3.2"/><circle cx="24" cy="21" r="4" fill="none" stroke="#fff" stroke-width="3.2"/>',
  phone: '<path d="M16 9l5 1 3 8-4 3c2 4 5 7 9 9l3-4 8 3 1 5c0 3-3 5-6 5C22 39 9 26 9 15c0-3 3-6 7-6z" fill="#fff"/>',
  web: '<circle cx="24" cy="24" r="14" fill="none" stroke="#fff" stroke-width="3"/><path d="M10 24h28M24 10c-6 7-6 21 0 28M24 10c6 7 6 21 0 28" fill="none" stroke="#fff" stroke-width="3"/>',
  tg: '<path d="M9 23l27-11c2-1 3 0 3 2l-5 23c0 2-2 2-3 1l-8-6-4 4c-1 1-2 0-2-1v-6l14-12-17 10-6-2c-2-1-2-2 1-2z" fill="#fff"/>',
}
const svg = (k, s = 48) => `<svg width="${s}" height="${s}" viewBox="0 0 48 48">${icon[k]}</svg>`
const ICONS = ['clock', 'bag', 'car', 'pin']
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
* { margin: 0; padding: 0; box-sizing: border-box; }
html, body { width: 1080px; height: 1350px; overflow: hidden; background: #05070c url(${img(BG, bgType)}) center/cover no-repeat; }
body { position: relative; font-family: 'Liberation Sans', 'DejaVu Sans', sans-serif; color: #fff; }
.shade-top { position: absolute; inset: 0 0 auto 0; height: 660px; background: linear-gradient(180deg, rgba(5,7,12,.86) 0%, rgba(5,7,12,.62) 55%, rgba(5,7,12,0) 100%); }
.shade-left { position: absolute; left: 0; top: 600px; width: 520px; height: 460px; background: linear-gradient(90deg, rgba(5,7,12,.72) 0%, rgba(5,7,12,.45) 65%, rgba(5,7,12,0) 100%); }
.shade-bottom { position: absolute; inset: auto 0 0 0; height: 330px; background: linear-gradient(0deg, rgba(5,7,12,.94) 0%, rgba(5,7,12,.82) 45%, rgba(5,7,12,0) 100%); }
#logo { position: absolute; left: 50%; top: 22px; transform: translateX(-50%); width: 450px; }
.h1 { position: absolute; left: 56px; top: 292px; height: 100px; display: flex; align-items: center; font-weight: 700; font-style: italic; font-size: 100px; line-height: 1; letter-spacing: -1px; text-transform: uppercase; white-space: nowrap; text-shadow: 0 3px 14px rgba(0,0,0,.55); }
.plate { position: absolute; left: 40px; top: 404px; height: 124px; display: flex; align-items: center; padding: 0 34px 4px 22px; background: ${ORANGE}; transform: skewX(-12deg); box-shadow: 0 6px 22px rgba(0,0,0,.45); }
.plate span { display: block; transform: skewX(12deg); font-weight: 700; font-style: italic; font-size: 100px; line-height: 1; letter-spacing: -1px; text-transform: uppercase; white-space: nowrap; }
.sub { position: absolute; left: 56px; top: 552px; max-width: 620px; padding-left: 18px; border-left: 7px solid ${ORANGE}; font-style: italic; font-weight: 700; font-size: 34px; line-height: 1.18; text-shadow: 0 2px 10px rgba(0,0,0,.7); }
.list { position: absolute; left: 52px; top: 656px; display: grid; gap: 18px; }
.item { display: flex; align-items: center; gap: 20px; height: 74px; }
.ic { width: 74px; height: 74px; border: 3px solid ${ORANGE}; border-radius: 16px; display: grid; place-items: center; background: rgba(8,10,16,.55); flex: none; }
.item b { display: block; max-width: 380px; font-style: italic; font-size: 31px; line-height: 1.12; text-shadow: 0 2px 10px rgba(0,0,0,.75); }
.cta { position: absolute; left: 40px; right: 40px; top: 1080px; height: 92px; background: ${ORANGE}; transform: skewX(-12deg); box-shadow: 0 6px 22px rgba(0,0,0,.45); display: grid; place-items: center; }
.cta span { transform: skewX(12deg); font-weight: 700; font-style: italic; font-size: 46px; letter-spacing: -.5px; white-space: nowrap; }
.contacts { position: absolute; left: 30px; right: 30px; top: 1222px; height: 90px; display: flex; align-items: center; justify-content: space-between; }
.c { display: flex; align-items: center; gap: 12px; font-weight: 700; font-size: 27px; white-space: nowrap; }
.ci { width: 46px; height: 46px; border-radius: 10px; background: ${ORANGE}; display: grid; place-items: center; flex: none; }
.sep { width: 2px; height: 50px; background: rgba(255,255,255,.35); }
</style></head><body>
<div class="shade-top"></div><div class="shade-left"></div><div class="shade-bottom"></div>
<img id="logo" alt="">
<div class="h1"><span id="h1">${esc(copy.headline)}</span></div>
<div class="plate"><span id="plate">${esc(copy.plate)}</span></div>
<div class="sub" id="sub">${esc(copy.subtitle)}</div>
<div class="list">${copy.benefits.map((t, i) => `<div class="item"><div class="ic">${svg(ICONS[i], 50)}</div><b class="benefit">${esc(t)}</b></div>`).join('')}</div>
<div class="cta"><span id="cta">${esc(copy.cta)}</span></div>
<div class="contacts">
  <div class="c"><div class="ci">${svg('phone', 30)}</div>${esc(process.env.BRAND_PHONE || '+1 202 555 0100')}</div><div class="sep"></div>
  <div class="c"><div class="ci">${svg('web', 32)}</div>${esc(process.env.BRAND_SITE || 'example.invalid')}</div><div class="sep"></div>
  <div class="c"><div class="ci">${svg('tg', 30)}</div>${esc(process.env.BRAND_TELEGRAM || '@example')}</div>
</div>
<script>
const im = new Image()
im.onload = () => {
  const c = document.createElement('canvas'); c.width = im.width; c.height = im.height
  const x = c.getContext('2d'); x.drawImage(im, 0, 0)
  const d = x.getImageData(0, 0, c.width, c.height).data
  let l = c.width, r = 0, t = c.height, b = 0
  for (let y = 0; y < c.height; y++) for (let X = 0; X < c.width; X++) if (d[(y * c.width + X) * 4 + 3] > 24) { if (X < l) l = X; if (X > r) r = X; if (y < t) t = y; if (y > b) b = y }
  const o = document.createElement('canvas'); o.width = r - l + 1; o.height = b - t + 1
  o.getContext('2d').drawImage(c, l, t, o.width, o.height, 0, 0, o.width, o.height)
  const logo = document.getElementById('logo'); logo.onload = () => { window.ready = true }; logo.src = o.toDataURL('image/png')
}
im.src = ${JSON.stringify(img(LOGO, 'image/png'))}
</script></body></html>`

const browser = await chromium.launch({ executablePath: CHROME })
let code = 0
try {
  const page = await browser.newPage({ viewport: { width: 1080, height: 1350 }, deviceScaleFactor: 1 })
  await page.setContent(html)
  await page.waitForFunction(() => window.ready === true, null, { timeout: 15000 })
  // fit each text: shrink to its floor; one line for the headline, the plate and the call; two lines for the rest
  const fit = await page.evaluate(() => {
    const lines = (el) => Math.round(el.getBoundingClientRect().height / (parseFloat(getComputedStyle(el).fontSize) * parseFloat(getComputedStyle(el).lineHeight) / parseFloat(getComputedStyle(el).fontSize) || 1))
    const shrink = (el, base, floor, ok) => { let s = base; el.style.fontSize = s + 'px'; while (!ok(el) && s > floor) { s -= 1; el.style.fontSize = s + 'px' } return { size: s, ok: ok(el) } }
    const lh = (el) => parseFloat(getComputedStyle(el).fontSize) * 1.18
    const width = (max) => (el) => el.getBoundingClientRect().width <= max
    const twoLines = (maxW) => (el) => el.getBoundingClientRect().width <= maxW + 1 && el.getBoundingClientRect().height <= lh(el) * 2 + 2
    const out = {}
    out.h1 = shrink(document.getElementById('h1'), 100, 60, width(968))
    out.plate = shrink(document.getElementById('plate'), 100, 60, width(930))
    out.sub = shrink(document.getElementById('sub'), 34, 26, twoLines(620))
    out.benefits = [...document.querySelectorAll('.benefit')].map((b) => shrink(b, 31, 24, twoLines(380)))
    out.cta = shrink(document.getElementById('cta'), 46, 32, width(930))
    return out
  })
  const boxes = await page.evaluate(() => Object.fromEntries(['#logo', '.h1', '.plate', '.sub', '.list', '.cta', '.contacts'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [s, [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)]] })))
  const keys = Object.keys(boxes)
  const overlaps = []
  for (let i = 0; i < keys.length; i++) for (let k = i + 1; k < keys.length; k++) { const a = boxes[keys[i]], b = boxes[keys[k]]; if (a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]) overlaps.push(`${keys[i]}/${keys[k]}`) }
  const outside = keys.filter((k) => { const a = boxes[k]; return a[0] < 0 || a[1] < 0 || a[2] > 1080 || a[3] > 1350 })
  const unfit = [['h1', fit.h1], ['plate', fit.plate], ['sub', fit.sub], ['cta', fit.cta], ...fit.benefits.map((b, i) => [`benefit${i + 1}`, b])].filter(([, f]) => !f.ok).map(([k]) => k)
  console.log(JSON.stringify({ fit, overlaps, outside, unfit }))
  if (overlaps.length || outside.length || unfit.length) code = 2
  else await page.screenshot({ path: OUT })
} finally {
  await browser.close()
}
process.exit(code)
