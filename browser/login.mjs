#!/usr/bin/env node
/**
 * A time-limited window for the OWNER to log in to Vse-Zakazy by hand in JARVIS's own browser profile. Start it with
 * login.sh (which adds the hard limit and the checks); this file is the window itself.
 *
 *   node browser/login.mjs [--minutes 10] [--port 9333] [--site https://vse-zakazy.ru] [--profile DIR]
 *
 * Chromium on the profile opens the site's front page; the owner types the login and the password into the page himself,
 * through the DevTools screencast of his own Chrome over an SSH tunnel (LOGIN.md). Nothing here reads, types, prints or
 * stores a password, a cookie or a page: the session lives in the profile only.
 *
 * Before it opens anything it checks that the port is free. After Chromium is up it checks, from this process, that the
 * debugging port answers on 127.0.0.1 and does NOT answer on any other address of the machine; if it does, the window is
 * closed at once. It ends by itself at the time limit, when Chromium goes away, on SIGINT/SIGTERM, and a watchdog forces
 * the exit if closing hangs. It does not touch a CAPTCHA: if the site shows one, the owner answers it or closes the window.
 */
import { chromium } from 'playwright-core'
import { chmodSync, mkdirSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import { DEFAULT_EXECUTABLE, DEFAULT_PROFILE, SITE } from './vzBrowser.mjs'

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : dflt
}
const minutes = Math.min(Math.max(Number(arg('minutes', 10)), 0.05), 30)
const port = Number(arg('port', 9333))
const site = arg('site', SITE)
const profile = arg('profile', DEFAULT_PROFILE)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('--port must be 1024..65535')

const listenable = (host) =>
  new Promise((ok) => {
    const s = net.createServer()
    s.once('error', () => ok(false))
    s.listen(port, host, () => s.close(() => ok(true)))
  })
const answers = (host) =>
  new Promise((ok) => {
    const c = net.connect({ host, port, timeout: 1500 })
    c.once('connect', () => (c.destroy(), ok(true)))
    c.once('error', () => ok(false))
    c.once('timeout', () => (c.destroy(), ok(false)))
  })

if (!(await listenable('127.0.0.1')) || !(await listenable('0.0.0.0'))) {
  console.error(`Port ${port} is not free: nothing was started.`)
  process.exit(3)
}

mkdirSync(profile, { recursive: true, mode: 0o700 })
chmodSync(profile, 0o700)
let closing = false
const stop = async (code = 0, why = 'time is up') => {
  if (closing) return
  closing = true
  setTimeout(() => process.exit(code || 1), 8_000).unref() // the watchdog: closing must not hang
  await ctx?.close().catch(() => {})
  console.log(`Login window closed (${why}); the session stays in the profile.`)
  process.exit(code)
}
let ctx
try {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: DEFAULT_EXECUTABLE,
    headless: true,
    chromiumSandbox: false,
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    viewport: { width: 1280, height: 900 },
    args: ['--disable-extensions', '--no-first-run', '--disable-sync', `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1'],
  })
} catch {
  console.error('Chromium did not start: nothing is open.')
  process.exit(4)
}
ctx.on('close', () => stop(0, 'the browser went away'))

// The port must answer on loopback and nowhere else.
const others = Object.values(os.networkInterfaces()).flat().filter((a) => a && !a.internal && a.family === 'IPv4').map((a) => a.address)
const reachable = (await Promise.all(others.map(answers))).some(Boolean)
if (!(await answers('127.0.0.1')) || reachable) await stop(5, reachable ? 'the debugging port answered on a non-loopback address' : 'the debugging port did not answer on loopback')

const page = ctx.pages()[0] ?? (await ctx.newPage())
await page.goto(site, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
console.log(`Login window open for ${minutes} min. DevTools on 127.0.0.1:${port} only (checked: not answering on ${others.length} other address(es)).`)
console.log(`On your computer:  ssh -L ${port}:127.0.0.1:${port} <this server>   then in Chrome open chrome://inspect → Configure → localhost:${port} → inspect the page.`)
console.log('Log in there yourself. Press Ctrl-C (or run login-stop.sh) when the cabinet is shown; it also closes by itself.')

process.on('SIGINT', () => stop(0, 'stopped'))
process.on('SIGTERM', () => stop(0, 'stopped'))
setTimeout(() => stop(0, 'time is up'), minutes * 60_000)
