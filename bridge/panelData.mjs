/**
 * What the owner's panel may read besides the hub: the unified memory and the working documents. Read-only: the database
 * is opened read-only, only .md files of the documents folder are served, and anything that looks like a key is masked.
 */
import { execFile } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, statfsSync } from 'node:fs'
import { loadavg, uptime } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const DOC = /^[a-z0-9][a-z0-9._-]{0,120}\.md$/i
const SECRET = /(?:^|[^A-Za-z0-9])(?:sk-|ghp_|github_pat_|xox[a-z]-|AKIA|eyJ)[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY|(?:password|пароль|token|токен|secret)\s*[:=]\s*\S{6,}/i
export const mask = (value, limit = 4000) => (typeof value !== 'string' ? value ?? null
  : value.slice(0, limit).split('\n').map((line) => (SECRET.test(line) ? '[скрыто: похоже на ключ]' : line)).join('\n'))

const TABLES = {
  knowledge: 'SELECT id, kind, project, topic, question, answer, status, confidence, updated_at FROM knowledge ORDER BY updated_at DESC LIMIT 500',
  lessons: 'SELECT id, project, problem, cause, fix, fix_status, occurrences, updated_at FROM lessons WHERE retired IS NULL OR retired = 0 ORDER BY updated_at DESC LIMIT 200',
  skills: 'SELECT id, project, name, applies_when, status, uses, successes, failures, updated_at FROM skills ORDER BY updated_at DESC LIMIT 200',
  rules: 'SELECT id, version, project, audience, priority, text, status, approved_at FROM mandatory_rules ORDER BY id LIMIT 200',
}

export function readMemory(file) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const out = {}
    for (const [name, sql] of Object.entries(TABLES)) {
      out[name] = db.prepare(sql).all().map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'string' ? mask(v) : v])))
    }
    return out
  } finally {
    db.close()
  }
}

export function listDocs(dir) {
  return readdirSync(dir).filter((name) => DOC.test(name)).flatMap((name) => {
    const stat = lstatSync(join(dir, name))
    if (!stat.isFile()) return []
    let title = null
    try {
      title = /^#\s+(.+)$/m.exec(readFileSync(join(dir, name), 'utf8').slice(0, 2000))?.[1] ?? null
    } catch {}
    return [{ name, title: mask(title, 160), size: stat.size, updatedAt: stat.mtime.toISOString() }]
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/** One document by its plain file name; a link, a path or another kind of file is not a document. */
export function readDoc(dir, name) {
  if (!DOC.test(name)) return null
  try {
    if (!lstatSync(join(dir, name)).isFile()) return null
    return { name, text: mask(readFileSync(join(dir, name), 'utf8'), 300_000) }
  } catch {
    return null
  }
}

/** The services the owner's system is made of, and the machine they run on — as systemd and the kernel report them. */
export const SERVICES = [
  ['jarvis-bridge', 'Мост JARVIS'], ['jarvis-agents', 'Хаб помощников'], ['jarvis-dot-gateway', 'Шлюз Dot'], ['jarvis-chatgpt-gateway', 'Шлюз ChatGPT'],
  ['jarvis-panel-door', 'Дверь панели'], ['yug-transfer', 'Панель Юг-Трансфер'], ['caddy', 'Веб-сервер'], ['ollama', 'Локальная модель'],
]
const show = (unit) => new Promise((done) => {
  execFile('systemctl', ['show', unit, '-p', 'LoadState,ActiveState,NRestarts,ActiveEnterTimestampMonotonic,MemoryCurrent'], { timeout: 5000 }, (error, stdout) => {
    done(error ? null : Object.fromEntries(stdout.trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2))))
  })
})

export async function readSystem({ ask = show, meminfo = () => readFileSync('/proc/meminfo', 'utf8'), disk = () => statfsSync('/'), up = uptime, load = loadavg } = {}) {
  const services = []
  for (const [unit, name] of SERVICES) {
    const s = await ask(unit)
    if (!s || s.LoadState === 'not-found') continue
    const since = Number(s.ActiveEnterTimestampMonotonic)
    const memory = Number(s.MemoryCurrent)
    services.push({ unit, name, state: s.ActiveState, restarts: Number(s.NRestarts) || 0, upSeconds: s.ActiveState === 'active' && since > 0 ? Math.max(0, Math.round(up() - since / 1e6)) : null,
      memory: Number.isSafeInteger(memory) ? memory : null })
  }
  const mem = Object.fromEntries([...meminfo().matchAll(/^(MemTotal|MemAvailable):\s+(\d+) kB/gm)].map((m) => [m[1], Number(m[2]) * 1024]))
  const d = disk()
  return { at: new Date().toISOString(), services, machine: { upSeconds: Math.round(up()), load: load().map((n) => Math.round(n * 100) / 100),
    memoryTotal: mem.MemTotal ?? null, memoryAvailable: mem.MemAvailable ?? null, diskTotal: d.blocks * d.bsize, diskFree: d.bavail * d.bsize } }
}
