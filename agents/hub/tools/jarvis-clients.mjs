#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, chownSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'

const file = process.env.HUB_CLIENTS || './config-agents/clients.json'
const keys = process.env.HUB_CLIENT_KEYS || './config/keys'
const optionTypes = {
  kind: { type: 'string' },
  scopes: { type: 'string' },
  expires: { type: 'string' },
  'per-minute': { type: 'string' },
  'act-for': { type: 'string' },
  owner: { type: 'string' },
  group: { type: 'string', default: 'jarvis-codex' },
  'grace-minutes': { type: 'string' },
}
const commandOptions = {
  list: [], add: ['kind', 'scopes', 'expires', 'per-minute', 'act-for', 'owner'],
  rotate: ['grace-minutes'], revoke: [], unrevoke: [], expire: [],
}

function account(path, name) {
  if (/^\d+$/.test(name) && Number(name) < 0xffffffff) return Number(name)
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const [entry, , id] = line.split(':')
    if (entry === name && /^\d+$/.test(id)) return Number(id)
  }
  throw new Error(`Unknown account: ${name}`)
}

function iso(value) {
  if (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) || !Number.isFinite(Date.parse(value)))
    throw new Error('Expected an ISO date')
  return new Date(value).toISOString()
}

function integer(value, min) {
  const n = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min) throw new Error('Invalid numeric option')
  return n
}

function load() {
  let stat
  try { stat = lstatSync(file) } catch (error) {
    if (error.code === 'ENOENT') return { clients: [] }
    throw error
  }
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) throw new Error('Unsafe registry')
  const registry = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(registry?.clients)) throw new Error('Invalid registry')
  return registry
}

function putTemp(path, data, mode, uid, gid) {
  const tmp = `${path}.${randomBytes(12).toString('hex')}.tmp`
  writeFileSync(tmp, data, { mode, flag: 'wx' })
  try {
    chownSync(tmp, uid, gid)
    chmodSync(tmp, mode)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
  return tmp
}

function save(registry, gid, keyPath, key, owner) {
  const registryTmp = putTemp(file, JSON.stringify(registry, null, 2) + '\n', 0o640, 0, gid)
  let keyTmp
  try {
    if (key !== undefined) keyTmp = putTemp(keyPath, key + '\n', 0o600, owner.uid, owner.gid)
    const previous = keyTmp && existsSync(file) ? readFileSync(file) : undefined
    renameSync(registryTmp, file)
    if (keyTmp) {
      try { renameSync(keyTmp, keyPath) } catch (error) {
        if (previous) renameSync(putTemp(file, previous, 0o640, 0, gid), file)
        else rmSync(file)
        throw error
      }
    }
  } finally {
    rmSync(registryTmp, { force: true })
    if (keyTmp) rmSync(keyTmp, { force: true })
  }
}

function acquireLock(lock) {
  // Publish a complete PID record atomically so a contender never sees an empty new lock.
  const tmp = putTemp(lock, process.pid + '\n', 0o600, 0, 0)
  try {
    for (;;) {
      try {
        linkSync(tmp, lock)
        return
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
      try {
        const stat = lstatSync(lock)
        const pidText = stat.isFile() && readFileSync(lock, 'utf8').trim()
        if (!/^[1-9]\d{0,9}$/.test(pidText) || Number(pidText) > 0x7fffffff) throw new Error('Invalid registry lock PID')
        try {
          process.kill(Number(pidText), 0)
          throw new Error('Registry is locked by a running process')
        } catch (error) {
          if (error.code !== 'ESRCH') throw error
        }
        const current = lstatSync(lock)
        if (stat.dev === current.dev && stat.ino === current.ino) rmSync(lock, { force: true })
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
  } finally {
    rmSync(tmp, { force: true })
  }
}

function main() {
  if (process.getuid() !== 0) throw new Error('Run as root')
  const { values, positionals: [command, id, expiry, ...extra] } = parseArgs({ options: optionTypes, allowPositionals: true })
  if (!Object.hasOwn(commandOptions, command) || extra.length
      || (command === 'list' ? id !== undefined : !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id ?? ''))
      || (command === 'expire') !== (expiry !== undefined)
      || Object.keys(values).some(option => option !== 'group' && !commandOptions[command].includes(option)))
    throw new Error('Usage: jarvis-clients list | add <id> --kind internal|external --scopes a,b | rotate <id> | revoke <id> | unrevoke <id> | expire <id> <ISO>')

  if (command === 'list') {
    const { clients } = load()
    console.log(JSON.stringify({ clients: clients.map(({ keys, ...client }) => ({
      ...client, keys: keys.map(({ createdAt, notAfter }) => ({ createdAt, notAfter })),
    })) }, null, 2))
    return
  }

  const gid = account('/etc/group', values.group)
  mkdirSync(dirname(file), { recursive: true, mode: 0o755 })
  const lock = file + '.lock'
  acquireLock(lock)
  try {
    const registry = load()
    let client = registry.clients.find(client => client.id === id)
    if (command === 'add' ? client : !client) throw new Error(command === 'add' ? 'Client already exists' : 'Unknown client')
    let keyPath, key, owner
    if (command === 'add' || command === 'rotate') {
      keyPath = join(keys, id + '.key')
      mkdirSync(keys, { recursive: true, mode: 0o755 })
      if (command === 'add') {
        if (!['internal', 'external'].includes(values.kind) || values.scopes === undefined)
          throw new Error('add requires --kind and --scopes')
        if (existsSync(keyPath)) throw new Error('Key file already exists')
        const uid = account('/etc/passwd', values.owner ?? 'root')
        owner = { uid, gid: 0 }
        client = { id, kind: values.kind, scopes: values.scopes.split(',').filter(Boolean), keys: [] }
        if (values.expires !== undefined) client.expiresAt = iso(values.expires)
        if (values['per-minute'] !== undefined) client.rate = { perMinute: integer(values['per-minute'], 1) }
        if (values['act-for'] !== undefined) client.actFor = values['act-for'].split(',').filter(Boolean)
        registry.clients.push(client)
      } else {
        owner = lstatSync(keyPath)
        if (!owner.isFile() || (owner.mode & 0o077) !== 0) throw new Error('Unsafe key file')
      }
      const now = Date.now()
      const grace = command === 'rotate' ? integer(values['grace-minutes'] ?? '10', 0) : 0
      const next = { createdAt: new Date(now).toISOString() }
      key = randomBytes(32).toString('base64url')
      next.sha256 = createHash('sha256').update(key).digest('hex')
      if (command === 'rotate') {
        // Keep the installed key valid until its replacement has been published.
        const notAfter = new Date(now + grace * 60_000).toISOString()
        client.keys.push(next)
        save(registry, gid)
        const keyTmp = putTemp(keyPath, key + '\n', 0o600, owner.uid, owner.gid)
        try {
          renameSync(keyTmp, keyPath)
        } finally {
          rmSync(keyTmp, { force: true })
        }
        client.keys = client.keys
          .filter(old => old.notAfter === undefined || Date.parse(old.notAfter) > now)
          .map(old => old === next || (old.notAfter && old.notAfter < notAfter) ? old : { ...old, notAfter })
        save(registry, gid)
        console.log(key)
        return
      }
      client.keys.push(next)
    } else if (command === 'expire') client.expiresAt = iso(expiry)
    else client.revoked = command === 'revoke'
    save(registry, gid, keyPath, key, owner)
    if (key !== undefined) console.log(key)
  } finally {
    rmSync(lock, { force: true })
  }
}

try { main() } catch (error) {
  console.error(`jarvis-clients: ${error.message}`)
  process.exitCode = 1
}
