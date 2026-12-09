/**
 * The courier between the JARVIS agents hub and the photo queue of Yug-Transfer's Instagram.
 *
 * It takes the finished JPEG pictures of hub jobs made «for the Instagram queue» and hands each, once, to the queue's own channel
 * (the panel's JARVIS socket, POST /queue/photo, behind its secret). The queue checks the file exactly as the panel's «Фото» window
 * does and answers; the courier writes that answer back into the hub. That is all it does:
 *
 * - it publishes nothing, and cannot: the channel has no publication, no switch, no schedule, no video queue;
 * - it talks over two local sockets only (the unit gives it no network at all) and never shows the secret to anyone;
 * - a picture is offered once; a resend after a lost answer is safe, because the queue recognises the same file (sha256) and says
 *   whose it is: ours means «added», another material means «already in the queue»;
 * - what the queue refuses for the file itself (format, size, proportions) is final; what is about the moment (the panel restarting,
 *   two uploads at once, little disk) is tried again a few times with growing pauses, then given up and shown.
 */
import { request } from 'node:http'
import { readFileSync } from 'node:fs'

const HUB = process.env.HUB_SOCKET || './run/hub.sock'
// Proves to the hub that this is the courier (root-only file); the helpers' user cannot read it (codex audit 06.12.2026).
// Stage 4.1: the courier's own key in the hub's client registry; the shared token only until every client has moved.
const CLIENT_KEY = (() => { try { return readFileSync(process.env.JARVIS_HUB_KEY || './config/keys/courier.key', 'utf8').trim() } catch { return '' } })()
const CALLER_TOKEN = CLIENT_KEY ? '' : (() => { try { return readFileSync(process.env.JARVIS_HUB_CALLER_TOKEN || './config/hub-caller-token', 'utf8').trim() } catch { return '' } })()
const QUEUE = process.env.QUEUE_SOCKET || '/run/yug-orch/jarvis.sock'
const TOKEN_FILE = process.env.QUEUE_TOKEN_FILE || '/etc/yug-transfer/jarvis.token'
const POLL_MS = Number(process.env.COURIER_POLL_MS || 10_000)
const MAX_ATTEMPTS = 5
const BACKOFF_MS = (process.env.COURIER_BACKOFF_MS || '60000,300000,900000,1800000').split(',').map(Number)
const PHOTO_MAX = 8 * 1024 * 1024
const log = (...a) => console.log('[courier]', ...a)

/** One request over a unix socket; never throws. `raw` keeps the answer as bytes. */
export function call(socketPath, method, path, { headers = {}, body = null, raw = false, timeoutMs = 60_000, max = PHOTO_MAX + 64 * 1024 } = {}) {
  return new Promise((resolve) => {
    let settled = false
    const done = (r) => {
      if (!settled) {
        settled = true
        resolve(r)
      }
    }
    const req = request({ agent: false, socketPath, method, path, timeout: timeoutMs, headers: { ...headers, ...(socketPath === HUB && headers['x-jarvis-client'] ? (CLIENT_KEY ? { 'x-jarvis-key': CLIENT_KEY } : CALLER_TOKEN ? { 'x-jarvis-hub-token': CALLER_TOKEN } : {}) : {}), ...(body ? { 'content-length': body.length } : {}) } }, (res) => {
      const parts = []
      let size = 0
      res.on('data', (c) => {
        size += c.length
        if (size > max) req.destroy(new Error('too large'))
        else parts.push(c)
      })
      res.on('end', () => {
        const status = res.statusCode ?? 0
        const buf = Buffer.concat(parts)
        if (raw) return done({ status, body: buf, type: String(res.headers['content-type'] ?? '') })
        try {
          done({ status, body: buf.length ? JSON.parse(buf.toString('utf8')) : null })
        } catch {
          done({ status, body: null })
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (err) => done({ status: 0, body: null, error: err.message }))
    req.end(body ?? undefined)
  })
}

const token = () => {
  try {
    const t = readFileSync(TOKEN_FILE, 'utf8').trim()
    return t.length >= 32 ? t : null
  } catch {
    return null
  }
}

/** What the queue's answer means for the picture. */
export function verdict(r, origin, attempts) {
  const error = typeof r.body?.error === 'string' ? r.body.error.slice(0, 300) : null
  if (r.status === 201) return { state: 'added', queueId: r.body?.id }
  if (r.status === 200 && r.body?.duplicate) return r.body.origin === origin ? { state: 'added', queueId: r.body.id } : { state: 'duplicate', queueId: r.body.id }
  // the file itself is what the queue refuses: sending it again changes nothing
  if ([400, 413, 415, 422].includes(r.status)) return { state: 'failed', error: error ?? `Очередь отказала (${r.status}).` }
  const why = r.status === 0 ? 'Очередь фото недоступна (панель Юг-Трансфера не отвечает).' : r.status === 401 ? 'Канал очереди не принял ключ доступа.' : r.status === 404 ? 'Канал очереди не знает приёма фото (старая версия панели).' : error ?? `Очередь ответила ${r.status}.`
  if (attempts + 1 >= MAX_ATTEMPTS) return { state: 'failed', error: `${why} Попыток: ${attempts + 1}, больше не повторяется.` }
  return { state: 'retry', error: why, retryInMs: BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length - 1)] }
}

async function report(d, v) {
  const body = Buffer.from(JSON.stringify(v))
  const r = await call(HUB, 'POST', `/api/jobs/${d.jobId}/items/${d.n}/queue`, { headers: { 'x-jarvis-client': 'courier', 'content-type': 'application/json' }, body, timeoutMs: 10_000 })
  if (r.status !== 200) log(`hub did not take the answer for ${d.jobId} #${d.n}: ${r.status} ${r.body?.error ?? r.error ?? ''}`)
  log(`${d.jobId} #${d.n}: ${v.state}${v.queueId ? ` ${v.queueId}` : ''}${v.error ? ` — ${v.error}` : ''}`)
}

/** One picture: from the hub, to the queue, the answer back to the hub. */
export async function deliver(d, secret) {
  const origin = `jarvis-codex:${d.jobId}#${d.n}`
  const pic = await call(HUB, 'GET', d.file, { headers: { 'x-jarvis-client': 'courier' }, raw: true, timeoutMs: 20_000 })
  if (pic.status === 404) return report(d, { state: 'failed', error: 'Файла картинки нет в хабе.' })
  if (pic.status !== 200 || !/^image\/jpeg/.test(pic.type) || !pic.body.length) return report(d, verdict({ status: 0, body: null }, origin, d.attempts))
  const headers = {
    'x-jarvis-token': secret,
    'content-type': 'image/jpeg',
    'x-origin': origin,
    'x-file-name': encodeURIComponent(`Codex ${d.jobId} №${d.n}.jpg`),
    'x-caption': Buffer.from(String(d.caption ?? ''), 'utf8').toString('base64'),
  }
  const r = await call(QUEUE, 'POST', '/queue/photo', { headers, body: pic.body, timeoutMs: 60_000, max: 256 * 1024 })
  return report(d, verdict(r, origin, d.attempts))
}

/**
 * The brand style reference the owner keeps in the panel, copied to the hub so Codex gets it: the hub's copy follows the panel's
 * (set, replaced, removed). The other way round never: the hub cannot change the panel's reference.
 */
export async function syncReference(secret) {
  const p = await call(QUEUE, 'GET', '/reference', { headers: { 'x-jarvis-token': secret }, timeoutMs: 10_000, max: 64 * 1024 })
  if (p.status !== 200) return // the panel down or without the reference: the hub keeps what it has
  const want = p.body?.reference ?? null
  const h = await call(HUB, 'GET', '/api/reference', { headers: { 'x-jarvis-client': 'courier' }, timeoutMs: 10_000, max: 64 * 1024 })
  if (h.status !== 200) return
  const have = h.body?.reference ?? null
  if ((want?.sha256 ?? null) === (have?.sha256 ?? null)) return
  if (!want) {
    const r = await call(HUB, 'DELETE', '/api/reference', { headers: { 'x-jarvis-client': 'courier' }, timeoutMs: 10_000, max: 64 * 1024 })
    return log(`reference removed in the hub: ${r.status}`)
  }
  const f = await call(QUEUE, 'GET', '/reference/file', { headers: { 'x-jarvis-token': secret }, raw: true, timeoutMs: 30_000, max: 11 * 1024 * 1024 })
  if (f.status !== 200) return log(`reference not read from the panel: ${f.status}`)
  const r = await call(HUB, 'POST', '/api/reference', { headers: { 'x-jarvis-client': 'courier', 'content-type': f.type, 'x-reference-sha256': want.sha256 }, body: f.body, timeoutMs: 30_000, max: 64 * 1024 })
  log(`reference ${have ? 'replaced' : 'set'} in the hub: ${r.status} ${want.sha256.slice(0, 12)}`)
}

let busy = false
let saidNoToken = false
export async function tick() {
  if (busy) return
  busy = true
  try {
    const secret = token()
    if (!secret) {
      if (!saidNoToken) log(`no readable secret in ${TOKEN_FILE}: nothing is delivered`)
      saidNoToken = true
      return
    }
    saidNoToken = false
    await syncReference(secret)
    const list = await call(HUB, 'GET', '/api/deliveries', { headers: { 'x-jarvis-client': 'courier' }, timeoutMs: 10_000, max: 512 * 1024 })
    const items = list.status === 200 && Array.isArray(list.body?.items) ? list.body.items : []
    for (const d of items.slice(0, 10)) {
      if (!/^j-\d{8}-[0-9a-f]{6}$/.test(d.jobId) || !Number.isInteger(d.n) || !/^\/jobs\/j-\d{8}-[0-9a-f]{6}\/\d{1,2}\.jpg$/.test(d.file)) continue
      await deliver(d, secret)
    }
  } catch (e) {
    log('tick failed:', e?.message)
  } finally {
    busy = false
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  log(`hub ${HUB} → queue ${QUEUE}, every ${POLL_MS / 1000} s`)
  const timer = setInterval(() => void tick(), POLL_MS)
  void tick()
  const stop = () => {
    clearInterval(timer)
    const wait = () => (busy ? setTimeout(wait, 200) : process.exit(0))
    wait()
    setTimeout(() => process.exit(0), 20_000).unref()
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}
