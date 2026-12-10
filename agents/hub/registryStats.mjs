import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fchmodSync, fsyncSync, openSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isLocalModelId, isRegistryCategory, isRegistryCode, looksSecret } from './registry.mjs'

const outcomes = ['success', 'failure', 'limit', 'auth', 'unavailable', 'cancelled', 'timeout']
const errorCodes = ['failed', 'limit', 'unauthorized', 'ineligible', 'down', 'transport', 'timeout',
  'busy', 'cancelled', 'local-cap', 'postprocess', 'unavailable', 'refused', 'other']
export const safeErrorCode = code => errorCodes.includes(code) ? code : 'other'
const archives = 5

const maxSeen = 2000
const epochPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const validEpoch = value => typeof value === 'string' && epochPattern.test(value)
const validAgent = value => isLocalModelId(value) || isRegistryCode(value) && !looksSecret(value)
const fingerprintPattern = /^[a-f0-9]{64}$/
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fields = (value, names) => object(value) && Object.keys(value).length === names.length
  && names.every(name => Object.hasOwn(value, name))
const integer = value => Number.isSafeInteger(value) && value >= 0
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value
const validSnapshot = stats => fields(stats, ['version', 'cursor', 'helpers', 'seen', ...(stats?.epoch === undefined ? [] : ['epoch'])])
  && (stats.epoch === undefined || validEpoch(stats.epoch))
  && stats.version === 1 && integer(stats.cursor)
  && object(stats.seen) && Object.entries(stats.seen).every(([id, value]) => fingerprintPattern.test(id) && value === true)
  && object(stats.helpers) && Object.entries(stats.helpers).every(([agent, helper]) =>
    validAgent(agent) && fields(helper, ['categories', 'recentErrors', 'lastSuccess', 'lastFailure'])
    && [helper.lastSuccess, helper.lastFailure].every(at => at === null || timestamp(at))
    && Array.isArray(helper.recentErrors) && helper.recentErrors.length <= 20
    && helper.recentErrors.every(code => errorCodes.includes(code))
    && object(helper.categories) && Object.entries(helper.categories).every(([category, counts]) =>
      isRegistryCategory(category) && object(counts) && Object.entries(counts).every(([outcome, count]) =>
        outcomes.includes(outcome) && fields(count, ['count', 'timedCount', 'totalDurationMs'])
        && Object.values(count).every(integer) && count.timedCount <= count.count)))
const validEvent = event => fields(event, ['seq', 'eventId', 'agent', 'category', 'outcome', 'at', 'durationMs', 'errorCode',
  ...(event?.epoch === undefined ? [] : ['epoch'])])
  && (event.epoch === undefined || validEpoch(event.epoch))
  && integer(event.seq) && event.seq > 0 && typeof event.eventId === 'string' && fingerprintPattern.test(event.eventId)
  && validAgent(event.agent) && isRegistryCategory(event.category) && outcomes.includes(event.outcome)
  && timestamp(event.at) && (event.durationMs === null || integer(event.durationMs))
  && (event.errorCode === null || errorCodes.includes(event.errorCode))

export function classifyAttempt(result) {
  if (result?.ok) return { outcome: 'success', errorCode: null }
  const kind = result?.kind ?? (result?.unavailable ? 'unavailable' : result?.refused ? 'refused' : 'failed')
  const outcome = kind === 'unauthorized' ? 'auth'
    : kind === 'local-cap' ? 'limit'
    : ['down', 'transport', 'ineligible', 'busy'].includes(kind) ? 'unavailable'
    : outcomes.includes(kind) && kind !== 'success' ? kind : 'failure'
  return { outcome, errorCode: kind }
}

function read(path) {
  try { return readFileSync(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return Buffer.alloc(0)
  }
}

function appendJournal(path, contents, sync) {
  const fd = openSync(path, 'a', 0o600)
  try {
    fchmodSync(fd, 0o600)
    writeFileSync(fd, contents)
    if (sync) fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function createRegistryStats(data, { rotateBytes = 8 * 1024 * 1024, log = () => {} } = {}) {
  const journal = join(data, 'registry-outcomes.jsonl')
  const snapshot = join(data, 'registry-stats.json')
  let candidate
  let saved
  try { saved = readFileSync(snapshot) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (saved) {
    try { candidate = JSON.parse(saved) } catch {}
    if (!validSnapshot(candidate)) {
      candidate = undefined
      renameSync(snapshot, snapshot + '.corrupt-' + Date.now())
      syncDirectory()
      log('corrupt registry statistics snapshot quarantined')
    }
  }
  const seen = new Set()
  let skippedLines = 0
  let timer
  let pending

  function syncDirectory() {
    const fd = openSync(data, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }

  async function checkpoint() {
    const { cursor, epoch, version } = stats
    const temporary = snapshot + '.' + randomUUID() + '.tmp'
    try {
      const file = await open(temporary, 'wx', 0o600)
      try {
        await file.writeFile(JSON.stringify({ version, cursor, epoch }).slice(0, -1) + ',"helpers":{')
        let separator = ''
        // Yield between bounded records so shutdown timers can run during serialization.
        for (const agent in stats.helpers) {
          if (stats.cursor !== cursor) return
          await file.writeFile(separator + JSON.stringify(agent) + ':' + JSON.stringify(stats.helpers[agent]))
          separator = ','
        }
        if (stats.cursor !== cursor) return
        await file.writeFile('},"seen":' + JSON.stringify(Object.fromEntries([...seen].map(id => [id, true]))) + '}')
        await file.sync()
      } finally {
        await file.close()
      }
      await rename(temporary, snapshot)
      const directory = await open(data, 'r')
      try { await directory.sync() } finally { await directory.close() }
      durableCursor = cursor
    } finally {
      await rm(temporary, { force: true })
    }
  }

  function flush() {
    clearTimeout(timer)
    timer = undefined
    if (pending) return pending.then(() => stats.cursor > durableCursor ? flush() : undefined)
    if (stats.cursor === durableCursor) return Promise.resolve()
    pending = checkpoint().finally(() => { pending = undefined })
    return pending
  }

  function scheduleCheckpoint() {
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      if (pending) {
        scheduleCheckpoint()
        return
      }
      flush().catch(() => log('registry statistics snapshot could not be saved'))
    }, 2000)
    timer.unref()
  }

  function remember(id) {
    seen.add(id)
    if (seen.size > maxSeen) seen.delete(seen.values().next().value)
  }

  function apply(event) {
    if (event.seq <= stats.cursor) return
    stats.cursor = event.seq
    if (seen.has(event.eventId)) return
    remember(event.eventId)
    const helper = stats.helpers[event.agent] ??= { categories: {}, recentErrors: [], lastSuccess: null, lastFailure: null }
    const category = helper.categories[event.category] ??= {}
    const aggregate = category[event.outcome] ??= { count: 0, timedCount: 0, totalDurationMs: 0 }
    aggregate.count = Math.min(Number.MAX_SAFE_INTEGER, aggregate.count + 1)
    if (event.durationMs !== null) {
      aggregate.timedCount = Math.min(Number.MAX_SAFE_INTEGER, aggregate.timedCount + 1)
      aggregate.totalDurationMs = Math.min(Number.MAX_SAFE_INTEGER, aggregate.totalDurationMs + event.durationMs)
    }
    if (event.outcome === 'success') helper.lastSuccess = event.at
    else helper.lastFailure = event.at
    if (event.errorCode !== null) {
      helper.recentErrors.push(event.errorCode)
      if (helper.recentErrors.length > 20) helper.recentErrors.shift()
    }
  }

  function scan(file, visit, { active = false, repair = false } = {}) {
    const bytes = read(file)
    const complete = bytes.lastIndexOf(10) + 1
    let lastSeq = 0
    const lines = bytes.subarray(0, complete).toString('utf8').split('\n')
    lines.pop()
    for (const line of lines) {
      let event
      try { event = JSON.parse(line) } catch {}
      if (!validEvent(event)) {
        if (repair) skippedLines++
        continue
      }
      if (visit(event)) lastSeq = Math.max(lastSeq, event.seq)
    }
    if (repair && complete < bytes.length) {
      skippedLines++
      if (active) truncateSync(file, complete)
    }
    return { size: complete, lastSeq }
  }

  const archive = i => journal + '.' + i
  let journalEpoch
  let firstEpochSeq = Infinity
  let cursorFound = false
  let tailSeq = candidate?.cursor
  let tailGap = false
  function identify(event) {
    if (event.epoch !== undefined && event.epoch !== journalEpoch) {
      journalEpoch = event.epoch
      firstEpochSeq = event.seq
      cursorFound = false
      tailSeq = candidate?.cursor
      tailGap = false
    }
    if (!journalEpoch || event.epoch !== journalEpoch || candidate?.epoch !== journalEpoch) return
    if (event.seq === candidate.cursor) cursorFound = true
    if (event.seq > candidate.cursor) {
      if (event.seq !== tailSeq + 1) tailGap = true
      tailSeq = event.seq
    }
  }
  for (let i = archives; i >= 1; i--) scan(archive(i), identify)
  scan(journal, identify)

  const epoch = journalEpoch ?? randomUUID()
  const stats = cursorFound && !tailGap
    ? { version: 1, epoch, cursor: candidate.cursor, helpers: candidate.helpers }
    : { version: 1, epoch, cursor: 0, helpers: {} }
  let durableCursor = stats.cursor
  const checkpointCursor = stats.cursor
  // Missing archives can shorten the dedup window on rebuild. A duplicate whose
  // original event fell out of the available journal can be counted once more.
  function replay(event) {
    if (event.epoch !== epoch && !(event.epoch === undefined && event.seq < firstEpochSeq)) return false
    if (event.seq <= checkpointCursor) remember(event.eventId)
    else apply(event)
    return true
  }
  const segments = Array.from({ length: archives + 1 })
  for (let i = archives; i >= 1; i--) segments[i] = scan(archive(i), replay, { repair: true }).lastSeq
  let active = scan(journal, replay, { active: true, repair: true })
  let recoverWrite = false
  if (skippedLines) log('invalid registry journal lines skipped', skippedLines)
  if (stats.cursor > durableCursor) scheduleCheckpoint()

  function rotate() {
    // Keep an uncheckpointed segment even when it exceeds the rotation threshold.
    if (segments[archives] > durableCursor) return
    for (let i = archives; i >= 1; i--) {
      const from = i === 1 ? journal : journal + '.' + (i - 1)
      try { renameSync(from, journal + '.' + i) } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    segments[0] = active.lastSeq
    for (let i = archives; i >= 1; i--) segments[i] = segments[i - 1]
    active = { size: 0, lastSeq: 0 }
    syncDirectory()
  }

  function recordAttemptOutcome({ agent, category, outcome, durationMs = null, errorCode = null, eventId }, { sync = true } = {}) {
    if (!validAgent(agent) || !isRegistryCategory(category) || !outcomes.includes(outcome) ||
        stats.cursor === Number.MAX_SAFE_INTEGER || typeof eventId !== 'string' || !eventId.length || eventId.length > 1024)
      throw new Error('Invalid registry outcome')
    if (recoverWrite) {
      active = scan(journal, replay, { active: true, repair: true })
      scheduleCheckpoint()
      recoverWrite = false
    }
    // Persist a fingerprint only. Caller IDs can include opaque correlation data.
    const fingerprint = createHash('sha256').update(eventId).digest('hex')
    if (seen.has(fingerprint)) return false
    const event = {
      epoch, seq: stats.cursor + 1, eventId: fingerprint, agent, category, outcome, at: new Date().toISOString(),
      durationMs: Number.isSafeInteger(durationMs) && durationMs >= 0 ? durationMs : null,
      errorCode: errorCode === null ? null : safeErrorCode(errorCode),
    }
    const line = JSON.stringify(event) + '\n'
    if (sync && active.size && active.size + Buffer.byteLength(line) > rotateBytes) rotate()
    recoverWrite = true
    appendJournal(journal, line, sync)
    if (sync && active.size === 0) syncDirectory()
    active.size += Buffer.byteLength(line)
    active.lastSeq = event.seq
    apply(event)
    recoverWrite = false
    scheduleCheckpoint()
    return true
  }

  return {
    recordAttemptOutcome, flush,
    get skippedLines() { return skippedLines },
    helperStats: agent => Object.hasOwn(stats.helpers, agent) ? structuredClone(stats.helpers[agent]) : null,
  }
}
