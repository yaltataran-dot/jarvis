import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const REVIEW_ROOT = process.env.HUB_REVIEW_ROOT || '.'
const FILE_MAX = 2 * 1024 * 1024
const TOTAL_MAX = 30 * 1024 * 1024
const FILE_COUNT_MAX = 3000
const DIRECTORY_DEPTH_MAX = 12
const SKIP_DIRS = new Set(['node_modules', 'dist', 'data', 'logs', '.git'])
const SUBTREES = new Map([
  ['bridge', /\.mjs$/], ['browser', /\.mjs$/], ['dispatcher', /\.mjs$/], ['scripts', /\.mjs$/],
  ['tests', /\.(mjs|ts)$/], ['shared', /\.(mjs|ts|mts)$/], ['src', /\.(ts|tsx|css)$/],
])
const excludedName = (name) => /^(?:\.env|credentials)|secret|token|\.(?:key|pem)$/i.test(name)
const allowedFile = (name, subtree) => subtree
  ? SUBTREES.get(subtree).test(name)
  : name === 'package.json' || name === 'index.html' || name === 'vite.config.ts' || /^tsconfig.*\.json$/.test(name)

export function validateBridgeCodeBody(body) {
  if (body?.scope !== 'jarvis') return { error: 'Доступен только аудит проекта JARVIS (scope: jarvis).', code: 400 }
  const { kind = 'review', readOnly, task } = body
  if (kind !== 'review' && kind !== 'analyze') return { error: 'Вид аудита: review или analyze.', code: 400 }
  if (readOnly === false) return { error: 'Аудит доступен только в режиме чтения.', code: 400 }
  for (const field of ['verify', 'out', 'inbox', 'prefer', 'only']) {
    if (Object.hasOwn(body, field)) return { error: `Поле ${field} недоступно для аудита.`, code: 400 }
  }
  const cleaned = typeof task === 'string' ? task.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim() : ''
  if (cleaned.length < 10 || task.length > 4000) return { error: 'Нужен текст задачи от 10 до 4000 знаков.', code: 400 }
  return { ok: true, kind, task: cleaned }
}

export class ReviewSnapshotError extends Error {}

export function buildReviewInbox({ root, teamIn, task }) {
  root = resolve(root)
  if (!lstatSync(root).isDirectory()) throw new ReviewSnapshotError('Корень проекта JARVIS должен быть обычным каталогом.')
  mkdirSync(teamIn, { recursive: true, mode: 0o700 })
  if (!lstatSync(teamIn).isDirectory()) throw new Error('Invalid team-in directory')
  const inbox = randomBytes(12).toString('hex')
  const dir = join(teamIn, inbox)
  const work = join(dir, 'work')
  const files = []
  const skipped = []
  // Left out on purpose by name (secrets): told to the helper, so it does not report them as missing.
  const withheld = []
  let total = 0

  const checkSize = (size, path) => {
    if (size > FILE_MAX) throw new ReviewSnapshotError(`Файл ${path} превышает 2 МБ.`)
    if (total + size > TOTAL_MAX) throw new ReviewSnapshotError('Снимок проекта превышает 30 МБ.')
  }

  const copy = (source, path) => {
    let fd
    try {
      fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (error) {
      if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error
      skipped.push(path)
      return
    }
    try {
      const stat = fstatSync(fd)
      if (stat.nlink !== 1) return
      if (!stat.isFile()) throw new Error('Review file changed during snapshot')
      if (files.length >= FILE_COUNT_MAX) throw new ReviewSnapshotError(`Снимок проекта превышает лимит в ${FILE_COUNT_MAX} файлов.`)
      checkSize(stat.size, path)
      const buffer = Buffer.allocUnsafe(Math.min(FILE_MAX, TOTAL_MAX - total) + 1)
      let size = 0
      while (size < buffer.length) {
        const bytes = readSync(fd, buffer, size, buffer.length - size, null)
        if (!bytes) break
        size += bytes
      }
      checkSize(size, path)
      const data = buffer.subarray(0, size)
      const target = join(work, path)
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      writeFileSync(target, data, { mode: 0o600 })
      files.push({ path, sha256: createHash('sha256').update(data).digest('hex'), mode: stat.mode & 0o777 })
      total += size
    } finally {
      closeSync(fd)
    }
  }

  const walk = (source, prefix = '', subtree = '', depth = 0) => {
    if (depth > DIRECTORY_DEPTH_MAX) throw new ReviewSnapshotError(`Каталог ${prefix} превышает предельную глубину ${DIRECTORY_DEPTH_MAX}.`)
    const fd = openSync(source, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      // Anchor child lookups to the open directory on Linux, even if its pathname changes.
      const current = `/proc/self/fd/${fd}`
      for (const name of readdirSync(current).sort()) {
        if (excludedName(name)) {
          if (subtree) withheld.push(prefix ? `${prefix}/${name}` : name)
          continue
        }
        if (SKIP_DIRS.has(name.toLowerCase())) continue
        if (!subtree && !SUBTREES.has(name) && !allowedFile(name, subtree)) continue
        const child = join(current, name)
        const path = prefix ? `${prefix}/${name}` : name
        const stat = lstatSync(child)
        if (stat.isDirectory() && (subtree || SUBTREES.has(name))) walk(child, path, subtree || name, depth + 1)
        if (stat.isFile() && allowedFile(name, subtree)) copy(child, path)
      }
    } finally {
      closeSync(fd)
    }
  }

  mkdirSync(dir, { mode: 0o700 })
  try {
    mkdirSync(work, { mode: 0o700 })
    walk(root)
    // Paths are data, not instructions: quoted and escaped, so a name cannot add a line to the task.
    const quoted = (list) => list.slice(0, 20).map((p) => JSON.stringify(p)).join(', ')
    if (withheld.length) task += `\nНамеренно не переданы (возможные секреты, это не ошибка проекта): ${quoted(withheld)}\n`
    if (skipped.length) task += `\nНе удалось прочитать (нет прав): ${quoted(skipped)}\n`
    writeFileSync(join(dir, 'task.md'), task, { mode: 0o600 })
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ root, files, skipped, withheld }), { mode: 0o600 })
    return inbox
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}
