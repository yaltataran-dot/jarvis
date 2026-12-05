import { spawnSync } from 'node:child_process'
import { closeSync, constants, lstatSync, openSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const { O_CREAT, O_NOFOLLOW, O_RDWR } = constants

function recoverLegacy(path, signal) {
  try {
    const file = lstatSync(path)
    if (!file.isFile()) return false
    const text = readFileSync(path, 'utf8').trim()
    if (!/^[1-9]\d{0,9}$/.test(text)) return false
    const pid = Number(text)
    if (pid > 0x7fffffff) return false
    try {
      signal(pid, 0)
      return false
    } catch (error) {
      if (error.code !== 'ESRCH') return false
    }
    const current = lstatSync(path)
    if (current.dev !== file.dev || current.ino !== file.ino || current.mtimeMs !== file.mtimeMs
        || readFileSync(path, 'utf8').trim() !== text) return false
    unlinkSync(path)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return true
    throw error
  }
}

/**
 * flock on an inherited descriptor remains held after the flock helper exits.
 * GPT, Codex, and their workers share this inode. The file itself must stay in
 * place. The kernel releases the lock when the last descriptor is closed.
 */
export function acquireProfileLock(home, { signal = process.kill } = {}) {
  const fd = openSync(join(home, 'codex.profile.flock'), O_CREAT | O_NOFOLLOW | O_RDWR, 0o600)
  let acquired = false
  try {
    const result = spawnSync('/usr/bin/flock', ['-n', '-E', '73', '-x', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
    })
    if (result.status === 73) return null
    if (result.error || result.status !== 0)
      throw new Error('Не удалось получить общую блокировку профиля Codex.')
    if (!recoverLegacy(join(home, 'codex.lock'), signal)) return null
    acquired = true
    let released = false
    return { fd, release() {
      if (released) return
      released = true
      closeSync(fd)
    } }
  } finally {
    if (!acquired) closeSync(fd)
  }
}
