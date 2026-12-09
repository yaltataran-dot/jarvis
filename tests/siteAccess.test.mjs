import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { accessMode, siteVerified } from '../bridge/memoryOwner.mjs'

/**
 * Production access to the bridge (owner TZ 06.12.2026, closing stage 3): with a site secret configured, a request
 * must carry the secret Caddy adds behind the site password. What any local process can write — an allowed Origin,
 * Host: jarvis.example.invalid, X-Forwarded-For, a dev origin — is refused. /health stays open (counts only).
 */
const ROOT = new URL('..', import.meta.url).pathname
const SECRET = 'q'.repeat(48)
const freePort = () => new Promise((resolve) => {
  const s = net.createServer()
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) })
})
let home, child, port, log = ''

const get = (path, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, headers: { Host: 'localhost', ...headers } }, (res) => {
    res.resume(); res.on('end', () => resolve(res.statusCode))
  })
  req.setTimeout(3000, () => req.destroy(new Error('timeout')))
  req.on('error', reject)
  req.end()
})
const socket = (headers) => new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Host: 'localhost', ...headers } })
  ws.on('open', () => { ws.close(); resolve('open') })
  ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
  ws.on('error', () => resolve('error'))
})

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'jarvis-site-'))
  port = await freePort()
  child = spawn(process.execPath, ['bridge/server.mjs'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, HOME: home, JARVIS_BRIDGE_PORT: String(port), JARVIS_DRY_ASK: '1', JARVIS_RULES_MODE: 'off', JARVIS_KB: '0',
      JARVIS_SITE_SECRET: SECRET, JARVIS_ALLOWED_ORIGINS: 'https://jarvis.example.invalid,http://localhost:15173' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  for (let i = 0; i < 100; i++) {
    if (await get('/health').catch(() => 0) === 200) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`bridge did not start:\n${log}`)
})
after(() => {
  child?.kill()
  rmSync(home, { recursive: true, force: true })
})

test('health stays open; other routes need the site secret', async () => {
  assert.equal(await get('/health'), 200)
  assert.equal(await get('/tts?text=x'), 403)
  assert.equal(await get('/scribe-token', { Origin: 'http://localhost:15173' }), 403, 'a dev origin from a local process')
  assert.equal(await get('/scribe-token', { Origin: 'https://jarvis.example.invalid', Host: 'jarvis.example.invalid', 'X-Forwarded-For': '192.0.2.1' }), 403, 'forged proxy headers')
  assert.equal(await get('/scribe-token', { Origin: 'https://jarvis.example.invalid', 'X-Jarvis-Site': 'x'.repeat(48) }), 403, 'a wrong secret')
  assert.equal(await get('/scribe-token', { 'X-Jarvis-Site': '' }), 403)
  assert.equal(await get('/scribe-token', { 'X-Jarvis-Site': SECRET.slice(1) }), 403)
  assert.notEqual(await get('/scribe-token', { Origin: 'https://jarvis.example.invalid', 'X-Jarvis-Site': SECRET }), 403, 'through the site')
})

test('the dialog socket needs the site secret: a forged origin no longer opens it', async () => {
  assert.equal(await socket({ Origin: 'http://localhost:15173' }), 403)
  assert.equal(await socket({ Origin: 'https://jarvis.example.invalid', Host: 'jarvis.example.invalid' }), 403)
  assert.equal(await socket({ Origin: 'https://jarvis.example.invalid', 'X-Jarvis-Site': SECRET }), 'open')
  assert.match(log, /not through the site/)
})

for (const origins of ['https://jarvis.example.invalid,http://localhost:15173', 'http://localhost:15173']) {
  test(`a bridge without a secret fails closed with allowed origins ${origins}`, async () => {
    const p2 = await freePort()
    const h2 = mkdtempSync(join(tmpdir(), 'jarvis-site2-'))
    const c2 = spawn(process.execPath, ['bridge/server.mjs'], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, HOME: h2, JARVIS_BRIDGE_PORT: String(p2), JARVIS_DRY_ASK: '1', JARVIS_RULES_MODE: 'off', JARVIS_KB: '0',
        JARVIS_ALLOWED_ORIGINS: origins },
      stdio: 'ignore',
    })
    try {
      const at = (path, headers) => new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: p2, path, headers: { Host: 'localhost', ...headers } }, (res) => { res.resume(); resolve(res.statusCode) })
        req.on('error', () => resolve(0))
        req.end()
      })
      for (let i = 0; i < 100 && await at('/health', {}) !== 200; i++) await new Promise((r) => setTimeout(r, 100))
      assert.equal(await at('/health', {}), 200)
      assert.equal(await at('/scribe-token', { Origin: 'http://localhost:15173' }), 403)
    } finally {
      c2.kill()
      rmSync(h2, { recursive: true, force: true })
    }
  })
}

test('development access requires the explicit flag regardless of allowed origins', () => {
  assert.deepEqual(accessMode({ JARVIS_ALLOWED_ORIGINS: 'https://jarvis.example.invalid' }), { dev: false, closed: true })
  assert.deepEqual(accessMode({}), { dev: false, closed: true })
  assert.deepEqual(accessMode({ JARVIS_DEV_ACCESS: '0' }), { dev: false, closed: true })
  assert.deepEqual(accessMode({ JARVIS_DEV_ACCESS: '1' }), { dev: true, closed: false })
  assert.deepEqual(accessMode({ JARVIS_SITE_SECRET: SECRET }), { dev: false, closed: false })
})

test('site verification rejects missing, empty, incorrect and unequal-byte-length secrets', () => {
  const verify = (headers) => siteVerified({ headers }, { secret: SECRET, allowDev: false })
  for (const got of ['', 'x'.repeat(48), SECRET.slice(1), 'я'.repeat(48)]) {
    assert.equal(verify({ 'x-jarvis-site': got }), false)
  }
  assert.equal(verify({}), false)
  assert.equal(verify({ 'x-jarvis-site': SECRET }), true)
})
