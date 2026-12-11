/**
 * Stage 6: writes the vault. Reads the knowledge database READ-ONLY, builds notes with the pure model, and syncs them to a
 * folder atomically. A note the owner has edited since the last export is never overwritten (it waits for the importer).
 */
import { DatabaseSync } from 'node:sqlite'
import { closeSync, constants, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { buildVault, LAYERS, PROJECT_IDS, sha } from './model.mjs'

export const MANIFEST_DIR = '.jarvis-vault'
const MANIFEST = 'manifest.json'
const reportName = /^otchet-[\w.-]{1,90}\.md$/

/** Rows for the model, from a read-only connection (writing is impossible, not just unused). */
export function loadRows(dbFile, { docsDir = null } = {}) {
  const db = new DatabaseSync(dbFile, { readOnly: true })
  try {
    const all = (sql) => db.prepare(sql).all()
    const optional = (sql) => { try { return all(sql) } catch { return [] } } // a table that this installation does not have
    const rows = {
      knowledge: all('SELECT * FROM knowledge'),
      lessons: all('SELECT * FROM lessons'),
      skills: all('SELECT * FROM skills'),
      episodes: all('SELECT id, project, task_id, kind, summary, signature, outcome, created_at FROM episodes'),
      rules: optional("SELECT id, project, audience, priority, text, status FROM mandatory_rules WHERE status = 'active'"),
      docs: [],
    }
    if (docsDir && existsSync(docsDir)) {
      for (const name of readdirSync(docsDir).sort()) {
        if (!reportName.test(name)) continue // only the reports of the work: the folder also holds notes of other kinds
        const file = join(docsDir, name)
        try { if (lstatSync(file).isFile()) rows.docs.push({ name, text: readFileSync(file, 'utf8') }) } catch { /* unreadable: skipped */ }
      }
    }
    return rows
  } finally {
    db.close()
  }
}

export const MAX_MARKDOWN_BYTES = 256 * 1024
export const MAX_VAULT_FILES = 20000
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024
const hashPattern = /^[0-9a-f]{64}$/
const idPattern = /^jarvis:[a-z]+:[\w:.-]+$/
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export function vaultRoot(root, create = false) {
  root = resolve(root)
  if (create && !existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 })
  return lstatSync(root, { throwIfNoEntry: false }) ? realpathSync(root) : root
}

export function inside(root, path, report) {
  const full = resolve(root, path)
  const rel = relative(root, full)
  if (!rel || rel === '..' || rel.startsWith('..' + sep)) return null
  const rootStat = lstatSync(root, { throwIfNoEntry: false })
  if (rootStat && !rootStat.isDirectory()) throw new Error('unsafe vault root')
  let current = root
  if (report) fixMode(current, 0o700, report)
  const parts = rel.split(sep)
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (stat && (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory()))) throw new Error(`unsafe vault path: ${current}`)
    if (report && stat?.isDirectory()) fixMode(current, 0o700, report)
  }
  return full
}

export function withVaultFd(file, before, callback) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd)
    if (before.dev !== stat.dev || before.ino !== stat.ino ||
        before.isFile() !== stat.isFile() || before.isDirectory() !== stat.isDirectory()) throw new Error('vault path changed during open')
    return callback(fd, stat)
  } finally { closeSync(fd) }
}

export function fixMode(file, mode, report) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat || !(mode === 0o700 ? stat.isDirectory() : stat.isFile()) ||
      stat.uid !== process.getuid?.() || (stat.mode & 0o7777) === mode) return
  withVaultFd(file, stat, (fd, opened) => {
    if (opened.isFile() && opened.nlink > 1) {
      const bytes = readFileSync(fd)
      if (!writeAtomic(file, bytes, () => {
        const latest = lstatSync(file, { throwIfNoEntry: false })
        return latest?.dev === opened.dev && latest.ino === opened.ino &&
          latest.size === opened.size && latest.mtimeMs === opened.mtimeMs && latest.ctimeMs === opened.ctimeMs
      }, report)) return
    } else fchmodSync(fd, mode)
    report.modesFixed++
  })
}

function readBounded(file, limit) {
  const before = lstatSync(file, { throwIfNoEntry: false })
  if (!before) return null
  if (!before.isFile()) throw new Error('unsafe vault file')
  return withVaultFd(file, before, (fd, stat) => {
    if (stat.size > limit) return false
    let bytes = Buffer.allocUnsafe(stat.size + 1)
    let used = 0
    while (true) {
      const count = readSync(fd, bytes, used, bytes.length - used, null)
      if (!count) return bytes.subarray(0, used)
      used += count
      if (used > limit) return false
      if (used === bytes.length) {
        const larger = Buffer.allocUnsafe(Math.min(bytes.length * 2, limit + 1))
        bytes.copy(larger)
        bytes = larger
      }
    }
  })
}

export function readMarkdown(file, text = false) {
  const bytes = readBounded(file, MAX_MARKDOWN_BYTES)
  if (bytes === false) return { tooBig: true }
  if (!bytes) return null
  const hash = sha(bytes)
  return text ? { hash, text: bytes.toString('utf8') } : { hash }
}

function ensureDir(root, dir, report) {
  let cur = root
  fixMode(cur, 0o700, report)
  for (const part of dir.split(sep).filter((part) => part && part !== '.')) {
    cur = join(cur, part)
    try { mkdirSync(cur, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    if (!lstatSync(cur).isDirectory()) throw new Error(`unsafe vault path: ${cur}`)
    fixMode(cur, 0o700, report)
  }
}

function writeAtomic(file, text, canReplace = () => true, report) {
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try { writeFileSync(fd, text); fchmodSync(fd, 0o600) } finally { closeSync(fd) }
    if (!canReplace()) return false
    const linked = lstatSync(file, { throwIfNoEntry: false })?.nlink > 1
    renameSync(temp, file)
    if (linked && report) report.hardlinked++
    return true
  } finally { rmSync(temp, { force: true }) }
}

export function lockVault(root, report) {
  ensureDir(root, MANIFEST_DIR, report)
  const lock = join(root, MANIFEST_DIR, 'lock')
  const busy = () => Object.assign(new Error('Vault is locked by another export or import.'), { code: 'VAULT_LOCKED' })
  const temp = mkdtempSync(`${lock}.tmp-`)
  const owner = join(temp, `pid-${process.pid}`)
  const checkOwners = (includeClaims) => {
    for (const entry of readdirSync(lock, { withFileTypes: true })) {
      const match = entry.isFile() && /^pid-([1-9]\d*)$/.exec(entry.name)
      const claimBytes = includeClaims && entry.isFile() && entry.name.startsWith('reap-') && readBounded(join(lock, entry.name), 16)
      const pid = Number(match?.[1] ?? (claimBytes ? claimBytes.toString() : 0))
      if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) continue
      try { process.kill(pid, 0); throw busy() } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
  }
  try {
    const fd = openSync(owner, 'wx', 0o600)
    try { writeFileSync(fd, String(process.pid)); fchmodSync(fd, 0o600) } finally { closeSync(fd) }
    fixMode(temp, 0o700, report)
    const stale = lstatSync(lock, { throwIfNoEntry: false })
    if (stale) {
      if (!stale.isDirectory() || Date.now() - stale.mtimeMs <= 60_000) throw busy()
      const displaced = `${lock}.${randomBytes(8).toString('hex')}.stale`
      // Contenders that saw the same stale generation must win the same exclusive claim before renaming.
      const claim = join(lock, `reap-${stale.ino}-${stale.ctimeMs}`)
      let claimed = false
      try {
        checkOwners(true)
        const latest = lstatSync(lock)
        if (latest.ino !== stale.ino || latest.dev !== stale.dev || latest.ctimeMs !== stale.ctimeMs) throw busy()
        linkSync(owner, claim)
        claimed = true
        const current = lstatSync(lock)
        if (current.ino !== stale.ino || current.dev !== stale.dev) throw busy()
        checkOwners(false)
        renameSync(lock, displaced)
      } catch {
        if (claimed) rmSync(claim, { force: true })
        throw busy()
      }
      rmSync(displaced, { recursive: true, force: true })
    }
    try { renameSync(temp, lock) } catch (error) {
      if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw busy()
      throw error
    }
  } finally { rmSync(temp, { recursive: true, force: true }) }
  return () => {
    const released = `${lock}.${randomBytes(8).toString('hex')}.released`
    renameSync(lock, released)
    rmSync(released, { recursive: true, force: true })
  }
}

function manifestPath(root) {
  const dir = join(root, MANIFEST_DIR)
  const file = join(dir, MANIFEST)
  for (const [path, kind] of [[root, 'directory'], [dir, 'directory'], [file, 'file']]) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && !(kind === 'directory' ? stat.isDirectory() : stat.isFile())) throw new Error('unsafe vault manifest path')
  }
  return file
}

function matchesPath(path, entry) {
  const parts = path.split('/')
  const [layer, project, kind, name] = parts
  if (!LAYERS.includes(layer) || !path.endsWith('.md') || /[\\\0]/.test(path) ||
      parts.some((part) => !part || part === '.' || part === '..')) return false
  if (layer === 'OUTPUT' && !reportName.test(project)) return false
  if (layer === 'OUTPUT' || layer === 'SCHEMAS') {
    return parts.length === 2 && entry.project === 'shared' &&
      entry.id === (layer === 'OUTPUT' ? `jarvis:document:${project}` : `jarvis:schema:${project.slice(0, -3)}`)
  }
  if (parts.length < 3 || !PROJECT_IDS.includes(project) || (entry.project !== undefined && entry.project !== project)) return false
  if (layer === 'RAW') {
    return parts.length === 4 && kind === 'episodes' && /^\d{4}-\d{2}-\d{2}\.md$/.test(name) &&
      entry.id === `jarvis:episodes:${project}:${name.slice(0, -3)}`
  }
  if (entry.local && entry.id === undefined) return layer === 'WIKI'
  if (parts.length !== 4) return false
  const prefix = kind === 'lesson' || kind === 'skill' ? kind : 'knowledge'
  const id = /^(-?\d+)-.+\.md$/u.exec(name)?.[1]
  return id !== undefined && entry.id === `jarvis:${prefix}:${id}` &&
    (prefix !== 'knowledge' || /^(fact|preference|qa|self|note|rule|decision|constraint)$/.test(kind))
}

const receiptKey = (path, hash) => sha(path) + ':' + hash
const capReceipts = (receipts) => Object.fromEntries(Object.entries(receipts).slice(-2000))

export function readManifest(root) {
  const bytes = readBounded(manifestPath(root), MAX_MANIFEST_BYTES)
  const files = Object.create(null)
  const manifestIssues = []
  if (bytes === null) return { files, manifestIssues, receipts: {} }
  if (bytes === false) throw new Error('vault manifest is too large')
  const manifest = JSON.parse(bytes.toString('utf8'))
  if (!object(manifest?.files)) throw new Error('invalid vault manifest')
  for (const [path, entry] of Object.entries(manifest.files)) {
    if (!object(entry) || !(typeof entry.id === 'string' && idPattern.test(entry.id) || entry.local === true && !Object.hasOwn(entry, 'id')) ||
        !(PROJECT_IDS.includes(entry.project) || !Object.hasOwn(entry, 'project')) ||
        !matchesPath(path, entry) || typeof entry.hash !== 'string' || !hashPattern.test(entry.hash) ||
        ['local', 'edited'].some((flag) => Object.hasOwn(entry, flag) && typeof entry[flag] !== 'boolean') ||
        (Object.hasOwn(entry, 'imported') && (!object(entry.imported) || typeof entry.imported.hash !== 'string' || !hashPattern.test(entry.imported.hash))) ||
        (Object.hasOwn(entry, 'importedHashes') && (!Array.isArray(entry.importedHashes) ||
          entry.importedHashes.length > 20 || entry.importedHashes.some((hash) => typeof hash !== 'string' || !hashPattern.test(hash))))) {
      manifestIssues.push(path)
      continue
    }
    files[path] = entry
  }
  const receipts = {}
  // Migrate old per-file receipts before applying the newer manifest-level history.
  for (const [path, entry] of Object.entries(files)) {
    const hashes = [...new Set([entry.imported?.hash, ...(entry.importedHashes ?? [])])]
    for (const hash of hashes.reverse()) if (hash) receipts[receiptKey(path, hash)] = true
    delete entry.imported
    delete entry.importedHashes
  }
  if (object(manifest.receipts)) {
    for (const [key, value] of Object.entries(manifest.receipts)) {
      if (value !== true || !/^[0-9a-f]{64}:[0-9a-f]{64}$/.test(key)) continue
      delete receipts[key]
      receipts[key] = true
    }
  }
  return { ...manifest, files, manifestIssues, receipts: capReceipts(receipts) }
}

export function writeManifest(root, { manifestIssues, ...manifest }, report) {
  const file = manifestPath(root)
  if (!existsSync(dirname(file))) ensureDir(root, MANIFEST_DIR, report ?? { modesFixed: 0 })
  const json = JSON.stringify(manifest, null, 1)
  if (Buffer.byteLength(json) > MAX_MANIFEST_BYTES) throw new Error('vault manifest is too large')
  const previous = lstatSync(file, { throwIfNoEntry: false })
  writeAtomic(file, json, undefined, report)
  if (report && previous && previous.uid === process.getuid?.() && (previous.mode & 0o7777) !== 0o600) report.modesFixed++
}

export function wasImported(manifest, path, hash) {
  return manifest.receipts[receiptKey(path, hash)] === true
}

export function recordReceipt(manifest, path, hash) {
  const key = receiptKey(path, hash)
  delete manifest.receipts[key]
  manifest.receipts[key] = true
  manifest.receipts = capReceipts(manifest.receipts)
}

function unchangedOnDisk(root, path, disk) {
  try {
    const latest = readMarkdown(inside(root, path))
    return !latest?.tooBig && latest?.hash === disk?.hash
  } catch { return false } // An unsafe or unreadable replacement must be left alone.
}

/** notes: Map from buildVault. Returns counts and the lists the owner needs (paths only, no texts). */
export function syncVault(root, notes, { dryRun = false, now = () => new Date(), withheld = 0 } = {}) {
  root = vaultRoot(root, !dryRun)
  const report = { written: [], unchanged: 0, edited: [], removed: [], kept: [], tooBig: [], truncated: false, modesFixed: 0, hardlinked: 0 }
  const modes = dryRun ? undefined : report
  const unlock = dryRun ? undefined : lockVault(root, report)
  try {
    const manifest = readManifest(root)
    report.manifestIssues = manifest.manifestIssues
    const next = Object.create(null)
    const budgetUsed = () => report.written.length + report.removed.length
    for (const [path, known] of Object.entries(manifest.files)) {
      if (notes.has(path)) continue
      const full = inside(root, path, modes)
      if (!full || !existsSync(full)) continue
      const disk = readMarkdown(full)
      if (disk?.tooBig) { report.tooBig.push(path); next[path] = known; continue }
      if (known.local) {
        if (modes && disk?.hash === known.hash) fixMode(full, 0o600, report)
        next[path] = known
        continue
      }
      if (known.edited || disk?.hash !== known.hash) { report.kept.push(path); next[path] = { ...known, edited: true }; continue }
      if (budgetUsed() >= MAX_VAULT_FILES) { report.truncated = true; next[path] = known; continue }
      if (!dryRun) {
        if (!unchangedOnDisk(root, path, disk)) {
          report.edited.push(path)
          next[path] = { ...known, edited: true }
          continue
        }
        rmSync(full, { force: true })
      }
      report.removed.push(path)
    }
    for (const [path, note] of notes) {
      if (!matchesPath(path, note)) throw new Error(`note path leaves the vault whitelist: ${path}`)
      const full = inside(root, path, modes)
      if (!full) throw new Error(`note path leaves the vault: ${path}`)
      const known = manifest.files[path]
      const metadata = { id: note.id, project: note.project, table: note.table, status: note.status, confidence: note.confidence, hash: note.hash }
      const disk = readMarkdown(full)
      if (disk?.tooBig || Buffer.byteLength(note.text) > MAX_MARKDOWN_BYTES) {
        report.tooBig.push(path)
        if (known) next[path] = known
        continue
      }
      const edited = () => {
        report.edited.push(path)
        next[path] = { ...(known ?? metadata), edited: true }
      }
      if (disk && (known ? known.local || known.edited || disk.hash !== known.hash : disk.hash !== note.hash)) { edited(); continue }
      if (disk?.hash === note.hash) {
        if (modes) fixMode(full, 0o600, report)
        report.unchanged++
      } else {
        if (budgetUsed() >= MAX_VAULT_FILES) {
          report.truncated = true
          if (known) next[path] = known
          continue
        }
        const rel = relative(root, full)
        if (!dryRun) {
          ensureDir(root, dirname(rel), report)
          if (!writeAtomic(full, note.text, () => unchangedOnDisk(root, rel, disk), report)) { edited(); continue }
        }
        report.written.push(path)
      }
      next[path] = metadata
    }
    if (!dryRun) {
      const exportedAt = now().toISOString()
      const latest = readManifest(root)
      if (report.truncated) {
        // Preserve baselines outside this run's budget, except for files actually removed.
        const removed = new Set(report.removed)
        for (const [path, entry] of Object.entries(latest.files)) {
          if (!Object.hasOwn(next, path) && !removed.has(path)) next[path] = entry
        }
      }
      report.manifestIssues = [...new Set([...report.manifestIssues, ...latest.manifestIssues])]
      writeManifest(root, { version: 1, exportedAt, withheld, files: next, receipts: latest.receipts }, report)
    }
    return report
  } finally { unlock?.() }
}

export function exportVault({ dbFile, root, docsDir = null, dryRun = false, now } = {}) {
  const { notes, withheld } = buildVault(loadRows(dbFile, { docsDir }))
  const report = syncVault(root, notes, { dryRun, now, withheld: withheld.length })
  return { notes: notes.size, withheld: withheld.length, withheldReasons: [...new Set(withheld.flatMap((w) => w.reasons))].sort(), ...report }
}
