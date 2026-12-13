// The password-protected site admits only the owner, so the panel has no per-viewer project filter.
import { randomBytes } from 'node:crypto'
import { readFile, chmod, lstat, mkdir, opendir, rename, rm, statfs, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { panelPage } from './page.mjs'

const PROJECTS = ['jarvis', 'yug-transfer', 'shared', 'tech', 'helpers']
const BACKUP_LIMIT = 14
const MIN_BACKUP_FREE_BYTES = 500_000_000
// Completed backups use the original timestamp format, with a suffix on new writes.
const BACKUP_NAME = /^knowledge-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-[0-9a-f]{12})?\.db(?![\s\S])/
let backingUp = false
const QUERY_ROUTES = new Set(['overview', 'search', 'lessons', 'skills', 'history', 'contradictions', 'stale', 'archive', 'usage'])
const unavailable = { unavailable: true }
const rows = (items) => Array.isArray(items) ? items.slice(0, 100) : []
const name = (value) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) && !value.includes('..') ? value : null
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null
const counts = (value) => Object.fromEntries(Object.entries(value ?? {}).slice(0, 100)
  .filter(([key, n]) => name(key) && count(n) !== null))
const limits = (value) => ({
  daily: count(value?.perDay), used: count(value?.used), remaining: count(value?.remaining),
})
const active = (value) => count(value?.active ?? value?.counts?.active) ??
  (Array.isArray(value) ? value.filter((row) => ['active', 'running', 'queued', 'pending', 'waiting', 'paused'].includes(row?.status)).length : null)

export const isPanelPath = (path) => path === '/panel' || path.startsWith('/panel/')

async function listBackups(panelDir, systemDir) {
  const panel = [], system = []
  const directories = [[panelDir, false, panel], [systemDir, true, system]]
  let read = 0, stats = directories.length
  for (const [dir, namesOnly, backups] of directories) {
    let entries
    try {
      if (!(await lstat(dir)).isDirectory()) continue
      entries = await opendir(dir, { bufferSize: 1 })
    } catch (err) {
      if (err.code === 'ENOENT' || (namesOnly && err.code === 'EACCES')) continue
      throw err
    }
    try {
      while (read < 200 && (namesOnly || stats < 30)) {
        const entry = await entries.read()
        if (!entry) break
        read++
        if (!entry.isFile() && !entry.isDirectory()) continue
        if (namesOnly) {
          backups.push({ name: entry.name })
          continue
        }
        stats++
        const stat = await lstat(join(dir, entry.name)).catch((err) => {
          if (err.code !== 'ENOENT') throw err
        })
        if (stat && (stat.isFile() || stat.isDirectory())) {
          backups.push({ name: entry.name, size: stat.size, mtime: stat.mtime.toISOString() })
        }
      }
    } finally {
      await entries.close()
    }
  }
  return [...panel.sort((a, b) => b.mtime.localeCompare(a.mtime)), ...system]
}

async function prepareBackupDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await lstat(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid()) throw new Error('Invalid panel backup directory')
  await chmod(dir, 0o700)
}

async function statIfPresent(path) {
  return lstat(path).catch((err) => {
    if (err.code !== 'ENOENT') throw err
  })
}

async function backupFreeBytes(dir, outDir) {
  const destination = (await statIfPresent(outDir))?.isDirectory() ? outDir : dir
  const { bavail, bsize } = await statfs(destination)
  return bavail * bsize
}

async function finalizeBackup(path) {
  const walPath = path + '-wal'
  const shmPath = path + '-shm'
  const [wal, shm] = await Promise.all([statIfPresent(walPath), statIfPresent(shmPath)])
  if ((wal && !wal.isFile()) || (shm && !shm.isFile())) throw new Error('Invalid SQLite sidecar')

  if (wal?.size) {
    if (!(await lstat(path)).isFile()) throw new Error('Invalid SQLite backup')
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path)
    try {
      if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy !== 0 ||
          db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') {
        throw new Error('Could not finalize SQLite backup')
      }
    } finally {
      db.close()
    }
  } else {
    if (wal) await unlink(walPath)
    if (shm) await unlink(shmPath)
  }
}

async function pruneBackups(dir, current) {
  const backups = []
  for await (const entry of await opendir(dir)) {
    const stamp = BACKUP_NAME.exec(entry.name)?.[1]
    if (!stamp || entry.name === current || !entry.isFile()) continue
    const iso = stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z')
    const time = Date.parse(iso)
    if (!Number.isFinite(time) || new Date(time).toISOString() !== iso) continue
    const stat = await statIfPresent(join(dir, entry.name))
    if (stat?.isFile() && stat.size > 0) backups.push({ name: entry.name, time })
  }
  backups.sort((a, b) => b.time - a.time || b.name.localeCompare(a.name))
  for (const { name } of backups.slice(BACKUP_LIMIT - 1)) {
    const path = join(dir, name)
    if ((await statIfPresent(path))?.isFile()) await unlink(path)
  }
}

export function createPanelHttp({
  queries, hub, knowledgeDir, backupsDir = './local', liveRegistry,
  now = Date.now, principals = [], viaSite = () => false, backupKnowledge,
  modelStatus, authStatusFile,
}) {
  let lastBackup = -Infinity
  let inFlight = 0

  const load = async (endpoint) => {
    if (!hub || inFlight >= 2) return null
    inFlight++
    let timer
    try {
      const call = Promise.resolve().then(() => hub.call('GET', '/api/' + endpoint, undefined, { timeoutMs: 3000 }))
      const deadline = new Promise((resolve) => { timer = setTimeout(resolve, 3000) })
      const result = await Promise.race([call, deadline])
      return result?.ok && result.body?.ok !== false ? result.body : null
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      inFlight--
    }
  }

  const sections = {
    async projects() {
      const overview = await queries.overview()
      return PROJECTS.map((project) => ({
        project, count: overview.knowledge.byProject[project] ?? 0,
        read: principals.filter((p) => p.read?.includes(project) && (project !== 'shared' || p.role === 'owner')).map((p) => p.id),
        write: principals.filter((p) => p.write?.includes(project) && (project !== 'shared' || p.role === 'owner')).map((p) => p.id),
      }))
    },
    async agents() {
      const registry = await load('registry')
      const helpers = registry?.helpers
      if (!Array.isArray(helpers)) return unavailable
      return {
        agents: rows(helpers).map((helper) => {
          const daily = Array.isArray(helper?.limits?.daily) ? helper.limits.daily : []
          return {
            id: name(helper?.descriptor?.id), kind: name(helper?.descriptor?.connection?.type), status: name(helper?.status),
            limits: rows(daily).slice(0, 6).map((entry) => ({ unit: name(entry?.unit), perDay: count(entry?.perDay), used: count(entry?.used), remaining: count(entry?.remaining) })),
            activeJobs: count(helper?.load?.activeJobs),
          }
        }),
        clients: [], // the hub does not publish client scopes over this route; shown as part of the access view elsewhere
      }
    },
    async queues() {
      const [overview, graphs] = await Promise.all(['overview', 'graphs'].map(load))
      const plans = await load('plans')
      if (!overview) return unavailable
      const live = (list, states) => Array.isArray(list) ? list.filter((row) => states.includes(row?.status)).length : null
      return {
        jobs: counts(overview.counts?.byState),
        activeGraphs: live(graphs?.graphs, ['running', 'paused', 'queued']),
        activePlans: live(plans?.plans, ['pending', 'checked', 'approved']),
      }
    },
    async models() {
      const registry = await load('registry')
      if (!Array.isArray(registry?.helpers)) return unavailable
      return rows(registry.helpers).filter((helper) => helper?.descriptor?.connection?.type === 'local-http').map((model) => {
        const daily = Array.isArray(model?.limits?.daily) ? model.limits.daily : []
        return { id: name(model?.descriptor?.id), status: name(model?.status), limits: limits(daily[0]) }
      })
    },
    // «Авторизация Claude»: what the engine knows now plus the last saved check of both profiles. No address, no token,
    // and no button that takes a code: signing in happens in Claude Code itself, on the server.
    async claude() {
      const text = (value) => typeof value === 'string' ? value.slice(0, 80) : null
      let saved = null
      try {
        if (authStatusFile && (await statIfPresent(authStatusFile))?.size < 16_384) saved = JSON.parse(await readFile(authStatusFile, 'utf8'))
      } catch {}
      const live = modelStatus?.()
      const of = (id) => Array.isArray(saved?.profiles) ? saved.profiles.find((row) => row?.id === id) : null
      const engine = of('engine'); const developer = of('developer')
      const reauth = (value) => value === true ? 'да' : value === false ? 'нет' : 'неизвестно'
      return [
        { name: 'Движок JARVIS', status: text(live?.state) ?? text(engine?.state) ?? 'неизвестно',
          reauth: live?.stop ? 'да' : reauth(engine?.needsLogin), subscription: text(engine?.subscription),
          lastOkAt: text(live?.lastOkAt) ?? text(engine?.lastOkAt), checkedAt: text(saved?.checkedAt) },
        { name: 'Claude Code (разработчик)', status: text(developer?.state) ?? 'неизвестно', reauth: reauth(developer?.needsLogin),
          subscription: text(developer?.subscription), expiresAt: text(developer?.expiresAt), checkedAt: text(saved?.checkedAt) },
        { name: 'Как авторизоваться', status: 'На сервере: node scripts/claude-auth.mjs login' },
      ]
    },
    mcp() {
      const configured = liveRegistry?.configured()
      if (!configured) return unavailable
      return Object.entries(configured).slice(0, 100)
        .map(([id, server]) => ({ name: name(id), status: name(server?.status ?? 'configured') }))
    },
    backups: () => listBackups(join(knowledgeDir(), 'backups-panel'), backupsDir),
  }

  return async (req, res) => {
    const url = req.url ?? ''
    const queryStart = url.indexOf('?')
    const path = queryStart === -1 ? url : url.slice(0, queryStart)
    if (!isPanelPath(path)) return false

    const headers = {
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; frame-ancestors 'self'",
    }
    const send = (status, data, extra = {}) => {
      const body = JSON.stringify(data)
      res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', ...extra })
      res.end(body)
      return true
    }

    try {
      if (!viaSite(req)) return send(403, { error: 'site-only' })

      const page = path === '/panel' || path === '/panel/'
      const route = /^\/panel\/api\/([a-z]+)$/.exec(path)?.[1]
      const backup = route === 'backup'
      if (!page && !backup && !QUERY_ROUTES.has(route) && !Object.hasOwn(sections, route)) {
        return send(404, { error: 'not-found' })
      }
      const method = backup ? 'POST' : 'GET'
      if (req.method !== method) return send(405, { error: 'method-not-allowed' }, { allow: method })
      if (backup && req.headers.origin !== 'https://jarvis.example.invalid') return send(403, { error: 'origin' })

      const params = new URLSearchParams(queryStart === -1 ? '' : url.slice(queryStart + 1))
      const options = {}
      for (const [key, value] of params) {
        if (Object.hasOwn(options, key)) return send(400, { error: 'invalid-parameters' })
        if (key === 'project' && PROJECTS.includes(value)) options.project = value
        else if (key === 'limit' && /^(?:[1-9][0-9]?|100)$/.test(value)) options.limit = Number(value)
        else if (key === 'q' && value.length <= 100) options.q = value
        else return send(400, { error: 'invalid-parameters' })
      }

      if (page) {
        const nonce = randomBytes(18).toString('base64')
        const html = panelPage(nonce, PROJECTS)
        res.writeHead(200, {
          ...headers, 'content-type': 'text/html; charset=utf-8',
          'content-security-policy': headers['content-security-policy'] +
            `; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'`,
        })
        res.end(html)
        return true
      }
      if (backup) {
        const time = Number(now())
        if (backingUp || time - lastBackup < 60_000) {
          return send(429, { error: 'rate-limit' }, { 'retry-after': String(Math.max(1, Math.ceil((lastBackup + 60_000 - time) / 1000))) })
        }
        lastBackup = time
        backingUp = true
        try {
          const dir = knowledgeDir()
          const outDir = join(dir, 'backups-panel')
          if (await backupFreeBytes(dir, outDir) < MIN_BACKUP_FREE_BYTES) {
            return send(507, { error: 'low-disk' })
          }
          await prepareBackupDir(outDir)
          const stamp = new Date(time).toISOString().replace(/[:.]/g, '-')
          const to = join(outDir, `knowledge-${stamp}-${randomBytes(6).toString('hex')}.db`)
          const partial = to + '.partial'
          try {
            await backupKnowledge({ dir, to: partial })
            const stat = await statIfPresent(partial)
            if (!stat?.isFile() || stat.size === 0) throw new Error('Invalid SQLite backup')
            await finalizeBackup(partial)
            await rename(partial, to)
          } catch {
            await Promise.allSettled([partial, partial + '-wal', partial + '-shm', partial + '-journal']
              .map((path) => rm(path, { force: true, recursive: true })))
            return send(500, { error: 'backup-failed' })
          }
          await pruneBackups(outDir, basename(to))
          return send(200, { name: basename(to) })
        } finally {
          backingUp = false
        }
      }
      const result = QUERY_ROUTES.has(route) ? await queries[route](options) : await sections[route]()
      const extra = {}
      if (route === 'backups') {
        const dir = knowledgeDir()
        const freeBytes = await backupFreeBytes(dir, join(dir, 'backups-panel')).catch(() => null)
        if (freeBytes !== null) extra['x-panel-free-bytes'] = String(freeBytes)
      }
      return send(200, Array.isArray(result) ? result.slice(0, options.limit ?? 100) : result, extra)
    } catch {
      return send(500, { error: 'panel-failed' })
    }
  }
}
