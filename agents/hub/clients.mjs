import { createHash, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'

const minute = 60_000
const day = 86_400_000
const validDate = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))
const strings = (values) => Array.isArray(values) && values.every(value => typeof value === 'string')
const validLimit = (value) => value === undefined || (Number.isSafeInteger(value) && value > 0)

function validClient(client) {
  return client && typeof client.id === 'string' && client.id.length > 0
    && ['internal', 'external'].includes(client.kind) && strings(client.scopes)
    && (client.actFor === undefined || strings(client.actFor))
    && (client.revoked === undefined || typeof client.revoked === 'boolean')
    && (client.expiresAt === undefined || validDate(client.expiresAt))
    && (client.rate === undefined || (client.rate && typeof client.rate === 'object'
      && !Array.isArray(client.rate) && validLimit(client.rate.perMinute) && validLimit(client.rate.perDay)))
    && Array.isArray(client.keys) && client.keys.every(key => key && typeof key.sha256 === 'string'
      && /^[a-f0-9]{64}$/i.test(key.sha256) && validDate(key.createdAt)
      && (key.notAfter === undefined || validDate(key.notAfter)))
}

export function hasScope(client, scope) {
  return client?.scopes?.includes(scope) === true
}

export function loadClients(file, { ownerUid = 0 } = {}) {
  let stamp, clients, lastError
  const limits = new Map()
  const failed = new Map()

  function readRegistry() {
    let fd
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
      const stat = fstatSync(fd, { bigint: true })
      if (!stat.isFile() || stat.uid !== BigInt(ownerUid) || (stat.mode & 0o022n) !== 0n)
        throw new Error('unsafe registry ownership or permissions')
      const nextStamp = [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join('/')
      if (nextStamp === stamp) return clients
      const registry = JSON.parse(readFileSync(fd, 'utf8'))
      if (!Array.isArray(registry?.clients) || !registry.clients.every(validClient))
        throw new Error('invalid registry')
      const nextClients = new Map(registry.clients.map(client => [client.id, client]))
      if (nextClients.size !== registry.clients.length) throw new Error('duplicate client ID')
      clients = nextClients
      stamp = nextStamp
      return clients
    } catch (error) {
      stamp = clients = undefined
      const now = Date.now()
      if (lastError === undefined || now - lastError >= 10 * minute) {
        lastError = now
        console.error('[hub] client registry unavailable:', error.code ?? 'invalid or unsafe registry')
      }
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  function reject(id, reason, now) {
    if (!failed.has(id)) failed.set(id, new Map())
    const reasons = failed.get(id)
    const entry = reasons.get(reason) ?? { count: 0 }
    entry.count++
    if (entry.warnedAt === undefined || now - entry.warnedAt >= minute) {
      entry.warnedAt = now
      console.warn('[hub] client authentication failed:', JSON.stringify(id), reason)
    }
    reasons.set(reason, entry)
    return { ok: false, reason }
  }

  function authenticate({ id, key, now = Date.now(), recheck = false }) {
    now = Number(now instanceof Date ? now : typeof now === 'string' ? Date.parse(now) : now)
    const registry = readRegistry()
    if (!registry) return reject('(unknown)', 'no-registry', now)
    const client = registry.get(id)
    if (!client) return reject('(unknown)', 'unknown', now)
    if (client.revoked) return reject(id, 'revoked', now)
    if (Date.parse(client.expiresAt) <= now) return reject(id, 'expired', now)
    if (typeof key !== 'string' || key.length < 32) return reject(id, 'bad-key', now)
    const digest = createHash('sha256').update(key).digest()
    const matches = client.keys.some(({ sha256, notAfter }) =>
      (notAfter === undefined || Date.parse(notAfter) > now) && timingSafeEqual(digest, Buffer.from(sha256, 'hex')))
    if (!matches) return reject(id, 'bad-key', now)

    return admit(client, now, recheck)
  }

  function admit(client, now, recheck) {
    const { id } = client
    if (recheck) return { ok: true, client }

    const window = limits.get(id) ?? {}
    const minuteBucket = Math.floor(now / minute)
    const dayBucket = Math.floor(now / day)
    if (window.minute !== minuteBucket) Object.assign(window, { minute: minuteBucket, perMinute: 0 })
    if (window.day !== dayBucket) Object.assign(window, { day: dayBucket, perDay: 0 })
    if (window.perMinute >= (client.rate?.perMinute ?? 120) || window.perDay >= (client.rate?.perDay ?? 5000))
      return reject(id, 'rate', now)
    window.perMinute++
    window.perDay++
    limits.set(id, window)
    return { ok: true, client }
  }

  function failures() {
    return [...failed].flatMap(([id, reasons]) =>
      [...reasons].map(([reason, { count }]) => ({ id, reason, count })))
  }

  // The caller has already checked the shared credential. Both entry
  // points consume the same client budget, including across key rotation.
  function legacyClient(id, now, recheck = false) {
    const client = readRegistry()?.get(id)
    if (client?.kind !== 'internal' || client.revoked || Date.parse(client.expiresAt) <= now) return null
    return admit(client, now, recheck).client ?? null
  }

  return { authenticate, failures, legacyClient }
}
