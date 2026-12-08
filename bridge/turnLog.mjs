import * as fs from 'node:fs/promises'
import { join } from 'node:path'

/**
 * The trace frames from the page, kept on disk as JSON lines.
 *
 * Off the voice path by construction: `add()` only pushes to an in-memory
 * queue and returns; a single async flush writes it out. A failing disk costs
 * log lines, never a turn. Size is bounded — `maxBytes` per file, `files`
 * files (trace.jsonl, .1, .2) — and the queue is bounded too.
 *
 * The page already strips dialogue words unless VITE_DIALOG_LOG=1; this
 * repeats the stripping on the bridge side, which has its own switch
 * (JARVIS_DIALOG_LOG=1), so a page cannot turn it on by itself.
 */

const DIALOG_KEYS = new Set(['text', 'said', 'heard'])
const SECRET = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|token|secret|password)\s*[=:]\s*\S+/gi,
  /\b[A-Za-z0-9_-]{32,}\b/g,
]

export function cleanValue(value, dialog) {
  let v = String(value).replace(/\s+/g, ' ')
  for (const re of SECRET) v = v.replace(re, '***')
  if (!dialog) v = v.replace(/["«“].*?["»”]/g, '"…"')
  return v.slice(0, 80)
}

export function cleanInfo(info, dialog) {
  const out = {}
  if (!info || typeof info !== 'object') return out
  for (const [k, v] of Object.entries(info)) {
    if (Object.keys(out).length >= 10) break
    if (!dialog && DIALOG_KEYS.has(k)) continue
    if (typeof v === 'number' || typeof v === 'boolean') out[String(k).slice(0, 20)] = v
    else if (typeof v === 'string') out[String(k).slice(0, 20)] = cleanValue(v, dialog)
  }
  return out
}

export function recordTrace(msg, { on, dialog, turnLog }) {
  if (on && typeof msg.step === 'string') {
    const at = typeof msg.at === 'number' ? msg.at : Date.now()
    const info = cleanInfo(msg.info, dialog)
    turnLog?.add(msg.step, info, at)
    const line = Object.entries(info)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')
    console.log(`[trace] ${msg.step.slice(0, 40)} ${line}`)
  }
}

export function createTurnLog({ dir, maxBytes = 2 * 1024 * 1024, files = 3, dialog = false, maxQueue = 2000,
  fsImpl = {}, now = Date.now, logError = console.error }) {
  const io = { ...fs, ...fsImpl }
  const base = join(dir, 'trace.jsonl')
  const nth = (i) => (i === 0 ? base : `${base}.${i}`)
  let queue = []
  let lost = 0
  let flushing = null
  let size = null
  let needsRotation = false
  let needsNewline = false
  let ok = true
  let lastError = null
  let lastErrorAt = null
  const reportedAt = new Map()

  const reportError = (error, operation) => {
    ok = false
    lastError = error?.code ?? 'UNKNOWN'
    lastErrorAt = now()
    if (lastErrorAt - (reportedAt.get(lastError) ?? -Infinity) >= 600_000) {
      reportedAt.set(lastError, lastErrorAt)
      logError(`[trace] turn log ${operation} failed: ${lastError}`)
    }
  }

  const rotate = async () => {
    needsRotation = true
    try {
      await io.rm(nth(files - 1), { force: true })
      for (let i = files - 2; i > 0; i--) {
        await io.rename(nth(i), nth(i + 1)).catch(() => {})
      }
      if (files > 1) await io.rename(base, nth(1))
    } catch (error) {
      await io.truncate(base, 0)
      reportError(error, 'rotation')
    }
    needsRotation = false
    needsNewline = false
    size = 0
  }

  const flush = async (batch) => {
    let written = 0
    try {
      await io.mkdir(dir, { recursive: true })
      if (size === null) {
        size = await io.stat(base).then((s) => s.size, (error) => {
          if (error.code === 'ENOENT') return 0
          throw error
        })
      }
      while (written < batch.length) {
        const carried = lost
        const first = carried ? `${batch[written].slice(0, -2)},"lost":${carried}}\n` : batch[written]
        let bytes = Buffer.byteLength(first)
        if (needsRotation || (size > 0 && size + bytes + Number(needsNewline) > maxBytes)) await rotate()
        const chunk = [needsNewline ? '\n' + first : first]
        bytes += Number(needsNewline)
        let end = written + 1
        for (; end < batch.length; end++) {
          const nextBytes = Buffer.byteLength(batch[end])
          if (size + bytes + nextBytes > maxBytes) break
          bytes += nextBytes
          chunk.push(batch[end])
        }
        needsNewline = true // An append may write only part of its data before failing.
        await io.appendFile(base, chunk.join(''))
        needsNewline = false
        size += bytes
        written = end
        lost -= carried
        ok = true
      }
    } catch (error) {
      size = null // An append may have written some bytes before failing.
      lost += batch.length - written
      reportError(error, 'write')
    }
  }

  const kick = () => {
    if (flushing || !queue.length) return
    const batch = queue
    queue = []
    flushing = flush(batch).finally(() => {
      flushing = null
      kick()
    })
  }

  return {
    /** Queue one page trace frame. Never throws, never waits. */
    add(step, info, at = Date.now()) {
      if (typeof step !== 'string') return
      if (queue.length >= maxQueue) {
        lost++
        return
      }
      try {
        const line = { t: at, step: cleanValue(step, false).slice(0, 40), ...cleanInfo(info, dialog) }
        delete line.lost
        queue.push(`${JSON.stringify(line)}\n`)
        kick()
      } catch {
        lost++
      }
    },
    health: () => ({ ok, lastError, lastErrorAt, lost }),
    /** Resolves when queued writes and loss accounting have finished. */
    async idle() {
      while (flushing) await flushing
    },
    path: base,
  }
}
