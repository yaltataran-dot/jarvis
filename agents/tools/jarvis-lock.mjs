#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// JARVIS_LOCK_CONFIG points to a root-owned JSON file with a nonempty "roots" array.
// Include every protected working copy or its parent in that array.
const MINUTE = 60_000

function missing(fn) {
  try {
    return fn()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function absolute(path, cwd = process.cwd()) {
  return isAbsolute(path) ? path : cwd + sep + path
}

// Resolve existing ancestors and follow even a dangling symlink before appending missing components.
function canonical(path, links = 0) {
  try {
    return realpathSync.native(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const stat = missing(() => lstatSync(path))
  if (stat?.isSymbolicLink()) {
    if (links >= 40) throw new Error('Слишком много символических ссылок')
    return canonical(absolute(readlinkSync(path), dirname(path)), links + 1)
  }
  return join(canonical(dirname(path), links), basename(path))
}

function configuredPath(name) {
  const path = process.env[name]
  if (!path || !isAbsolute(path)) throw new Error(name + ' requires an absolute path')
  return path
}

function configuredRoots() {
  const path = configuredPath('JARVIS_LOCK_CONFIG')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022)) {
      throw new Error('JARVIS_LOCK_CONFIG must name a root-owned regular file without group or other write access')
    }
    return JSON.parse(readFileSync(fd, 'utf8')).roots
  } finally {
    closeSync(fd)
  }
}

function pidNumber(value) {
  return /^[1-9]\d*$/.test(value ?? '') && Number.isSafeInteger(Number(value)) ? Number(value) : null
}

function claudeParent(procDir) {
  for (let pid = process.ppid; pid > 1;) {
    const stat = missing(() => readFileSync(join(procDir, String(pid), 'stat'), 'utf8'))
    const fields = stat && /^\d+ \((.*)\) \S (\d+) /.exec(stat)
    if (!fields) break
    if (fields[1] === 'claude') return pid
    pid = Number(fields[2])
  }
  return null
}

function identity(hook, procDir) {
  const session = hook ? hook.session_id : process.env.CLAUDE_CODE_SESSION_ID
  if (!session) return { session: 'manual:' + process.ppid, pid: process.ppid }
  return { session, pid: pidNumber(process.env.CLAUDE_PID) ?? (hook ? claudeParent(procDir) : null) }
}

class Conflict extends Error {
  constructor(lease) {
    super(`Рабочая копия ${lease.root} занята сеансом ${lease.session} с ${lease.acquiredAt}${lease.pid ? ` (PID ${lease.pid})` : ''}`)
  }
}

function transaction(dir, use) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
      throw new Error('Неверный владелец или права каталога аренд: ' + dir)
    }
    // flock locks the inherited open file description until this process closes it, even after a crash.
    const result = spawnSync('/usr/bin/flock', ['-x', '-w', '5', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error('Не удалось получить доступ к каталогу аренд')
    return use()
  } finally {
    closeSync(fd)
  }
}

function lockStore({ dir = configuredPath('JARVIS_LOCK_DIR'), procDir = '/proc', now = Date.now } = {}, owner) {
  const file = root => join(dir, createHash('sha256').update(root).digest('hex') + '.json')
  const read = path => {
    const data = missing(() => readFileSync(path, 'utf8'))
    // An empty reservation can remain if its creator stopped before publishing.
    return data ? JSON.parse(data) : undefined
  }
  const live = (lease, time) => lease && time - Date.parse(lease.usedAt) < (lease.pid ? 120 : 30) * MINUTE
    && (!lease.pid || missing(() => statSync(join(procDir, String(lease.pid)))))
  const conflict = (lease, time) => live(lease, time) && lease.session !== owner.session

  function claimRoots(roots) {
    if (!roots.length) return
    transaction(dir, () => {
      const time = now()
      const current = roots.map(root => read(file(root)))
      for (const lease of current) if (conflict(lease, time)) throw new Conflict(lease)
      for (const [index, root] of roots.entries()) {
        const path = file(root)
        const old = current[index]
        const previous = live(old, time) ? old : null
        const timestamp = new Date(time).toISOString()
        const lease = { root, ...owner, pid: owner.pid ?? previous?.pid ?? null,
          acquiredAt: previous?.acquiredAt ?? timestamp, usedAt: timestamp }
        // Publish complete JSON atomically. The directory lock protects replacement and expiry decisions.
        const pending = path + '.pending'
        rmSync(pending, { force: true })
        writeFileSync(pending, JSON.stringify(lease) + '\n', { flag: 'wx', mode: 0o600 })
        if (!previous) {
          rmSync(path, { force: true })
          closeSync(openSync(path, 'wx', 0o600))
        }
        renameSync(pending, path)
      }
    })
  }

  return {
    claimRoots,
    check(root) {
      if (!root) return
      transaction(dir, () => {
        const lease = read(file(root))
        if (conflict(lease, now())) throw new Conflict(lease)
      })
    },
    list() {
      return transaction(dir, () => {
        const time = now()
        return readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
          .map(name => read(join(dir, name))).filter(lease => live(lease, time))
      })
    },
    release(root, all, force) {
      if (!root && !all) return
      transaction(dir, () => {
        const paths = all ? readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
          .map(name => join(dir, name)) : [file(root)]
        for (const path of paths) {
          const lease = read(path)
          if (!lease) continue
          if (force || lease.session === owner.session) rmSync(path)
          else if (!all) throw new Conflict(lease)
        }
      })
    },
  }
}

function protectedRoots(options) {
  const roots = options.roots ?? configuredRoots()
  if (!Array.isArray(roots) || !roots.length ||
      roots.some(path => typeof path !== 'string' || !isAbsolute(path))) {
    throw new Error('JARVIS_LOCK_CONFIG requires a nonempty array of absolute roots')
  }
  return roots.map(path => ({ path: resolve(path), root: canonical(path) }))
}

function containingRoot(path, roots) {
  const target = canonical(path)
  return roots.map(entry => entry.root).filter(root => {
    const rest = relative(root, target)
    return rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest)
  }).sort((a, b) => b.length - a.length)[0]
}

export function claim(path, options = {}) {
  const root = containingRoot(absolute(path), protectedRoots(options))
  lockStore(options, identity(null, options.procDir ?? '/proc')).claimRoots(root ? [root] : [])
}

function bashRoots(command, cwd, roots) {
  const found = new Set([containingRoot(cwd, roots)])
  for (const { path, root } of roots) {
    for (const name of new Set([path, root])) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp(`(?:^|[\\s"'=;|&<>()])${escaped}(?=$|[/\\s"';|&<>()])`).test(command)) found.add(root)
    }
  }
  // Also recognize literal relative paths and aliases (including spaces in quoted arguments).
  for (const match of command.matchAll(/"([^"]*)"|'([^']*)'|([^\s"'=;|&<>()]+)/g)) {
    const path = match[1] ?? match[2] ?? match[3]
    try {
      const candidate = absolute(path, cwd)
      if (path.includes('/') || missing(() => lstatSync(candidate))?.isSymbolicLink()) {
        found.add(containingRoot(candidate, roots))
      }
    } catch (error) {
      if (!['ENOTDIR', 'ENAMETOOLONG'].includes(error.code)) throw error
    }
  }
  found.delete(undefined)
  return [...found]
}

export function main(args, options = {}) {
  const [command, ...rest] = args
  let writeHook = false
  try {
    if (command === 'hook') {
      const hook = JSON.parse(readFileSync(0, 'utf8'))
      const { cwd, tool_name: tool, tool_input: input } = hook
      let targets
      writeHook = ['Edit', 'Write', 'NotebookEdit', 'Bash'].includes(tool)
      if (['Edit', 'Write', 'NotebookEdit'].includes(tool)) {
        const path = input.file_path ?? input.notebook_path
        targets = [containingRoot(absolute(path, cwd), protectedRoots(options))].filter(Boolean)
      } else if (tool === 'Bash') {
        targets = bashRoots(input.command, absolute(cwd), protectedRoots(options))
      } else {
        return 0
      }
      lockStore(options, identity(hook, options.procDir ?? '/proc')).claimRoots(targets)
      return 0
    }

    const roots = protectedRoots(options)
    const store = lockStore(options, identity(null, options.procDir ?? '/proc'))
    if (command === 'status' && !rest.length) {
      for (const lease of store.list()) console.log(new Conflict(lease).message)
      return 0
    }
    const force = command === 'release' && rest.includes('--force')
    const paths = force ? rest.filter(arg => arg !== '--force') : rest
    if (!['acquire', 'release', 'check'].includes(command) || paths.length !== 1
        || (paths[0].startsWith('--') && !(command === 'release' && paths[0] === '--all'))) {
      throw new Error('Команды: status | acquire <путь> | release <путь>|--all [--force] | check <путь> | hook')
    }
    const all = command === 'release' && paths[0] === '--all'
    const root = all ? undefined : containingRoot(absolute(paths[0]), roots)
    if (command === 'release') store.release(root, all, force)
    else if (command === 'check') {
      store.check(root)
      console.log('Рабочая копия свободна или занята вашим сеансом')
    } else if (root) store.claimRoots([root])
    return 0
  } catch (error) {
    if (command === 'hook' && error instanceof Conflict) {
      console.error(error.message + '. Дождитесь освобождения, работайте в отдельной копии git worktree или используйте Read для чтения.')
      return 2
    }
    console.error(String(error.message).split('\n')[0])
    if (writeHook) return 2
    return command === 'check' && error instanceof Conflict ? 3 : 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
