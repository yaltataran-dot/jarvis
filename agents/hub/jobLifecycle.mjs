import fs from 'node:fs'
import { createHash } from 'node:crypto'

export const STATES = Object.freeze([
  'CREATED', 'QUEUED', 'CLAIMED', 'RUNNING', 'PAUSED', 'RETRY', 'REVIEW',
  'COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT',
])
export const TERMINAL = Object.freeze(['COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT'])
export const TRANSITIONS = Object.freeze(Object.fromEntries(Object.entries({
  CREATED: ['QUEUED', 'CANCELLED', 'FAILED'],
  QUEUED: ['CLAIMED', 'RUNNING', 'PAUSED', 'CANCELLED', 'FAILED', 'TIMEOUT', 'REVIEW'],
  CLAIMED: ['RUNNING', 'QUEUED', 'RETRY', 'CANCELLED', 'FAILED', 'TIMEOUT', 'PAUSED'],
  RUNNING: ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT', 'RETRY', 'PAUSED', 'REVIEW'],
  PAUSED: ['QUEUED', 'RUNNING', 'CANCELLED', 'FAILED', 'TIMEOUT'],
  RETRY: ['QUEUED', 'CANCELLED', 'FAILED', 'TIMEOUT'],
  REVIEW: ['COMPLETED', 'FAILED', 'CANCELLED', 'QUEUED', 'TIMEOUT', 'REVIEW'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
  TIMEOUT: [],
}).map(([state, targets]) => [state, Object.freeze(targets)])))

const canTransition = (from, to) => Object.hasOwn(TRANSITIONS, from) && TRANSITIONS[from].includes(to)
const active = state => state === 'CLAIMED' || state === 'RUNNING'
export const MAX_ATTEMPTS = 3
export const unknownOutcome = job => (job.type === 'code' && (job.readOnly !== true || Boolean(job.outFile))) ||
  job.workflow?.dispatched || job.dispatched ||
  Object.values(job.workflowWrites ?? {}).some(write => write.status === 'started')
const defaultLeaseMs = 60 * 60_000
const time = value => new Date(value).getTime()

const legacyStates = Object.freeze({
  created: 'CREATED', queued: 'QUEUED', running: 'RUNNING', done: 'COMPLETED',
  partial: 'COMPLETED', failed: 'FAILED', error: 'FAILED', unauthorized: 'FAILED',
  limit: 'FAILED', interrupted: 'FAILED', cancelled: 'CANCELLED', expired: 'TIMEOUT',
  deadline: 'TIMEOUT', 'waiting-confirmation': 'REVIEW',
})
const legacyStatuses = Object.freeze({
  CREATED: 'created', QUEUED: 'queued', CLAIMED: 'running', RUNNING: 'running',
  PAUSED: 'queued', RETRY: 'queued', REVIEW: 'waiting-confirmation',
  COMPLETED: 'done', FAILED: 'failed', CANCELLED: 'cancelled', TIMEOUT: 'expired',
})

export function fromLegacy(job) {
  let state = Object.hasOwn(legacyStates, job.status) ? legacyStates[job.status] : 'CREATED'
  let reason = null
  if (state === 'QUEUED') {
    if (job.rulesBlocked || job.agentHold || job.workflowWait) {
      state = 'PAUSED'
      reason = job.rulesBlocked ? 'rules-blocked' : job.agentHold ? 'agent-hold' : 'workflow-wait'
    } else if (job.resumeDot || job.leaseReleased || job.retry || job.rerouted ||
      (job.tried?.length > 1 && job.tried.at(-1)?.agent === job.agent)) {
      state = 'RETRY'
      reason = 'returned-to-queue'
    }
  } else if (state === 'RUNNING' && ['dot', 'chatgpt'].includes(job.agent) &&
      (job.acceptedAt || job.inboxClaim) && (!job.startedAt || job.startedAt === job.acceptedAt)) {
    state = 'CLAIMED'
  } else if (job.status === 'interrupted' && unknownOutcome(job)) {
    state = 'REVIEW'
    reason = 'unknown-outcome'
  } else if (job.status === 'expired' && job.workflow?.confirmation && !job.workflow.confirmation.approved) {
    state = 'REVIEW'
    reason = 'expired'
  } else if (state === 'REVIEW') {
    reason = 'action-approval'
  }
  return {
    state, attempt: job.attempts ?? (job.type === 'code' ? job.tried?.length ?? 0 : job.startedAt ? 1 : 0),
    since: TERMINAL.includes(state) ? job.finishedAt ?? job.createdAt ?? null
      : job.startedAt ?? job.acceptedAt ?? job.createdAt ?? null,
    reason, seq: 0, ...(job.status === 'partial' ? { partial: true } : {}),
  }
}

function legacyStatus(state, job, legacy) {
  if (legacy !== undefined) return legacy
  if (state === 'COMPLETED' && (job.lifecycle?.partial || job.partial)) return 'partial'
  if (state === 'REVIEW' && job.lifecycle?.reason === 'unknown-outcome') return 'interrupted'
  if (state === 'REVIEW' && job.lifecycle?.reason === 'expired') return 'expired'
  if (Object.hasOwn(legacyStates, job.status) && fromLegacy(job).state === state) return job.status
  return legacyStatuses[state]
}

export class LifecycleRefused extends Error {
  constructor(from, to, cause) {
    super(`Lifecycle transition refused: ${from} → ${to}`, { cause })
    this.name = 'LifecycleRefused'
    this.from = from
    this.to = to
  }
}

function intermediate(value) {
  if (!value) return null
  const answer = typeof value === 'string' ? value : value.text
  if (typeof answer === 'string') {
    return {
      length: Buffer.byteLength(answer),
      sha256: createHash('sha256').update(answer).digest('hex'),
    }
  }
  return { length: value.length ?? null, sha256: value.sha256 ?? null }
}

function makeLease(holder, at, duration) {
  if (!holder || !Number.isFinite(duration) || duration <= 0) throw new RangeError('Invalid lifecycle lease')
  return { holder, expiresAt: new Date(time(at) + duration).toISOString(), renewedAt: at }
}

function applyLegacy(job, state, legacy) {
  job.status = legacyStatus(state, job, legacy)
}

function apply(job, entry) {
  const { to: state, attempt, at: since, reason, seq, partial, lease } = entry
  job.lifecycle = { state, attempt, since, reason, seq, ...(partial ? { partial: true } : {}) }
  applyLegacy(job, state, entry.legacy)
  if (lease) job.lease = lease
  else delete job.lease
}

export function createLifecycle(dataDir, { rules = () => ({}), log = console, now = Date.now } = {}) {
  const journalPath = `${dataDir}/job-transitions.jsonl`
  // A retried transition gets a new sequence even when recovery kept the older snapshot.
  const journalSequences = new Map()
  const warn = typeof log === 'function' ? log : message => log?.warn?.(message)

  const rotationBytes = 8 * 1024 * 1024
  const keepArchives = 5
  const historyLimit = 100
  const jobs = new Map()
  const recentTerminal = new Set()
  const activeSnapshots = new Set()
  const archivedHistory = new Map()
  const orphansByJob = new Map()
  let archives
  let generation = 0
  let journalFailure

  const archivePath = number => `${dataDir}/job-transitions.${number}.jsonl`
  const isTransition = entry => Number.isInteger(entry.seq) && (
    ['created', 'migration'].includes(entry.event) ||
    (entry.event === 'transition' && STATES.includes(entry.from) && STATES.includes(entry.to)) ||
    (entry.event === undefined && canTransition(entry.from, entry.to)))

  function readFile(path, budget) {
    let source
    let clipped = false
    try {
      if (!budget) source = fs.readFileSync(path, 'utf8')
      else {
        const fd = fs.openSync(path, 'r')
        try {
          const size = fs.fstatSync(fd).size
          const bytes = Buffer.alloc(Math.min(budget.remaining, size))
          clipped = size > bytes.length
          budget.remaining -= bytes.length
          const count = fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length)
          source = bytes.toString('utf8', 0, count)
        } finally { fs.closeSync(fd) }
      }
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
    const lines = source.split('\n')
    if (lines.pop()) warn('Ignoring truncated lifecycle journal tail')
    if (clipped) lines.shift()
    const entries = []
    for (const [index, line] of lines.entries()) {
      try {
        const entry = JSON.parse(line)
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error()
        entries.push(entry)
      } catch {
        warn(`Ignoring corrupt lifecycle journal line ${index + 1}`)
      }
    }
    return entries
  }

  function archiveNumbers() {
    return fs.readdirSync(dataDir).flatMap(name => {
      const match = /^job-transitions\.([1-9]\d*)\.jsonl$/.exec(name)
      return match && Number.isSafeInteger(Number(match[1])) ? [Number(match[1])] : []
    }).sort((a, b) => a - b)
  }

  function readAll() {
    return [...archiveNumbers().slice(-keepArchives).flatMap(number => readFile(archivePath(number))),
      ...readFile(journalPath)]
  }

  const read = jobId => readAll().filter(entry => entry.job === jobId)

  function index(entry, segment) {
    const id = entry.job
    if (isTransition(entry) || entry.event === 'diverged') {
      journalSequences.set(id, Math.max(journalSequences.get(id) ?? 0, entry.seq, entry.snapshotSeq ?? 0))
    }
    if (entry.event === 'orphan') {
      if (!orphansByJob.has(id) && orphansByJob.size >= 200) orphansByJob.delete(orphansByJob.keys().next().value)
      orphansByJob.set(id, entry)
      return
    }
    let job = jobs.get(id)
    if (!job) jobs.set(id, job = { history: [], errors: [] })
    job.segment = segment
    if (isTransition(entry)) {
      job.tail = entry
      if (job.history.length === historyLimit) job.history.shift()
      job.history.push(entry)
      recentTerminal.delete(id)
      if (TERMINAL.includes(entry.to)) {
        if (archives) activeSnapshots.delete(id)
        recentTerminal.add(id)
        if (recentTerminal.size > 200) recentTerminal.delete(recentTerminal.keys().next().value)
      }
    } else if (entry.event === 'diverged') job.tail = entry
    if (entry.event === 'intermediate') job.output = entry
    else if (!['diverged', 'orphan'].includes(entry.event) &&
        (entry.error || entry.event === 'violation' || ['FAILED', 'TIMEOUT'].includes(entry.to))) {
      if (job.errors.length === 20) job.errors.shift()
      job.errors.push(entry)
    }
  }

  // Keep the open segment indexed so ordinary history reads never reopen it.
  function pruneIndex() {
    for (const [id, job] of jobs) {
      const terminal = TERMINAL.includes(job.tail?.snapshotState ?? job.tail?.to)
      if (job.segment !== generation && (!job.tail || terminal) && !recentTerminal.has(id) && !activeSnapshots.has(id)) jobs.delete(id)
    }
  }

  function readTail(numbers, budget) {
    const segments = []
    for (const number of numbers.slice().reverse()) {
      if (budget.remaining <= 0) break
      const path = number === generation ? journalPath : archivePath(number)
      segments.unshift({ number, entries: readFile(path, budget) })
    }
    return segments
  }

  function loadIndex(budget = { remaining: rotationBytes }) {
    const numbers = archiveNumbers()
    generation = (numbers.at(-1) ?? 0) + 1
    const segments = readTail([...numbers.slice(-keepArchives), generation], budget)
    for (const { number, entries } of segments) {
      for (const entry of entries) index(entry, number)
    }
    archives = numbers
    pruneIndex()
    return segments.flatMap(segment => segment.entries)
  }

  function rotate(dir) {
    fs.renameSync(journalPath, archivePath(generation))
    archives.push(generation++)
    archivedHistory.clear()
    pruneIndex()
    while (archives.length > keepArchives) {
      fs.unlinkSync(archivePath(archives[0]))
      archives.shift()
    }
    fs.fsyncSync(dir)
  }

  function append(...entries) {
    if (journalFailure) throw journalFailure
    if (!archives) loadIndex()
    const bytes = Buffer.from(entries.map(entry => JSON.stringify(entry) + '\n').join(''))
    const dir = fs.openSync(dataDir, 'r')
    try {
      let size = 0
      try { size = fs.statSync(journalPath).size } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (size && size + bytes.length > rotationBytes) {
        rotate(dir)
        size = 0
      }
      const file = fs.openSync(journalPath, 'a+', 0o600)
      try {
        fs.fchmodSync(file, 0o600)
        const last = Buffer.alloc(1)
        if (size) fs.readSync(file, last, 0, 1, size - 1)
        // Keep an incomplete record invalid after giving it a line ending.
        const record = size && last[0] !== 10 ? Buffer.concat([Buffer.from('!\n'), bytes]) : bytes
        try {
          let written = 0
          while (written < record.length) {
            const count = fs.writeSync(file, record, written, record.length - written)
            if (!count) throw new Error('Empty lifecycle journal write')
            written += count
          }
          fs.fsyncSync(file)
          fs.fsyncSync(dir)
        } catch (error) {
          try {
            fs.ftruncateSync(file, size)
            fs.fsyncSync(file)
          } catch {
            journalFailure = error
            warn('Could not roll back failed lifecycle journal write')
          }
          throw error
        }
        for (const entry of entries) index(entry, generation)
      } finally {
        fs.closeSync(file)
      }
    } finally {
      fs.closeSync(dir)
    }
  }

  function transition(job, to, ctx = {}) {
    const current = job.lifecycle ?? fromLegacy(job)
    const creating = ctx.initial === 'created' && to === 'QUEUED'
    const from = creating ? 'CREATED' : current.state
    const initial = ctx.initial === 'migration' || creating
    const legal = initial ? !job.lifecycle && STATES.includes(to) : canTransition(from, to) &&
      (from !== 'REVIEW' || to !== 'QUEUED' || ctx.actor === 'owner') &&
      (from !== 'QUEUED' || to !== 'REVIEW' || (ctx.actor === 'recovery' && ctx.reason === 'unknown-outcome'))
    try {
      if (!archives) loadIndex()
      const at = new Date(ctx.at ?? now()).toISOString()
      const executor = ctx.executor ?? job.agent ?? null
      const { seq: rulesSeq, fingerprint } = rules()
      const entry = {
        event: legal && ctx.initial === 'migration' ? 'migration' : legal ? 'transition' : 'violation',
        at: initial ? current.since ?? at : at,
        seq: legal ? Math.max(current.seq, journalSequences.get(job.id) ?? 0) + 1 + Number(creating) : current.seq,
        job: job.id, project: job.project ?? null,
        from: ctx.initial === 'migration' ? null : from, to, executor,
        attempt: legal ? ctx.attempt ?? current.attempt : current.attempt,
        reason: ctx.reason ?? null, actor: ctx.actor ?? 'hub',
        rules: { seq: rulesSeq ?? null, fingerprint: fingerprint ?? null },
        intermediate: intermediate(ctx.intermediate),
        error: ctx.error instanceof Error ? ctx.error.name : ctx.error ?? null,
      }
      if (legal && ctx.legacy !== undefined) entry.legacy = ctx.legacy
      if (legal && active(to)) {
        entry.lease = ctx.lease ?? (to === 'CLAIMED' ? null : job.lease) ?? makeLease(ctx.holder ?? executor ?? 'hub', at, ctx.leaseMs ?? defaultLeaseMs)
      }
      if (legal && to === 'COMPLETED' && (ctx.partial ?? job.partial ?? current.partial)) entry.partial = true
      if (creating && legal) {
        append({ ...entry, event: 'created', seq: entry.seq - 1, from: null, to: 'CREATED',
          reason: 'created', legacy: 'created' }, entry)
      } else append(entry)
      if (legal) {
        apply(job, entry)
        return { ok: true, from, to }
      }
    } catch (error) {
      throw new LifecycleRefused(from, to, error)
    }
    throw new LifecycleRefused(from, to)
  }

  // The synchronous check and append share one turn of the hub's event loop.
  function claim(job, holder, { leaseMs = defaultLeaseMs, reason, attempt } = {}) {
    const current = job.lifecycle ?? fromLegacy(job)
    attempt ??= Math.max(current.attempt, job.attempts ?? 0) + 1
    const refused = { ok: false, from: current.state, to: 'CLAIMED' }
    if (Math.max(current.attempt, job.attempts ?? 0) >= MAX_ATTEMPTS || attempt > MAX_ATTEMPTS ||
        !canTransition(current.state, 'CLAIMED')) return refused
    const at = new Date(now()).toISOString()
    return transition(job, 'CLAIMED', { at, holder, lease: makeLease(holder, at, leaseMs), actor: holder, reason, attempt })
  }

  function recordDispatch(job, executor) {
    const { state, seq } = job.lifecycle ?? fromLegacy(job)
    if (state !== 'QUEUED') return false
    append({ event: 'dispatch', job: job.id, seq, executor, at: new Date(now()).toISOString() })
    return true
  }

  function recordShutdown(job, state) {
    append({ event: 'shutdown', job: job.id, state })
  }

  function renew(job, holder) {
    const lease = job.lease
    const at = new Date(now()).toISOString()
    if (!active((job.lifecycle ?? fromLegacy(job)).state) || !lease ||
        lease.holder !== holder || time(lease.expiresAt) <= time(at)) return false
    job.lease = makeLease(holder, at, time(lease.expiresAt) - time(lease.renewedAt))
    return true
  }

  function recordOutput(job, output) {
    if (job.lifecycle?.state !== 'RUNNING' || !output?.length) return false
    const bytes = Buffer.isBuffer(output) ? output : Buffer.from(output)
    append({
      event: 'intermediate', job: job.id, seq: job.lifecycle.seq, at: new Date(now()).toISOString(),
      intermediate: { length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
    })
    return true
  }

  function expireLeases(jobs, at = now()) {
    const expired = []
    for (const job of jobs) {
      const current = job.lifecycle ?? fromLegacy(job)
      if (job.status === 'cancelled' || !active(current.state) || !job.lease || !(time(job.lease.expiresAt) <= time(at))) continue
      if (unknownOutcome(job)) {
        if (current.state === 'CLAIMED') transition(job, 'RUNNING', { at, reason: 'unknown-outcome', actor: 'recovery' })
        transition(job, 'REVIEW', { at, reason: 'unknown-outcome', actor: 'recovery' })
        expired.push({ job, action: 'review' })
        continue
      }
      const timedOut = (job.deadlineAt != null && time(job.deadlineAt) <= time(at)) ||
        current.attempt >= Math.min(job.maxAttempts ?? MAX_ATTEMPTS, MAX_ATTEMPTS)
      transition(job, timedOut ? 'TIMEOUT' : 'RETRY', { at, reason: 'lease-expired', actor: 'recovery' })
      expired.push({ job, action: timedOut ? 'timeout' : 'retry' })
    }
    return expired
  }

  function reconcile(snapshots, { onOrphan, onCancel } = {}) {
    if (journalFailure) throw journalFailure
    const byId = new Map(Array.from(snapshots, job => [job.id, job]))
    for (const job of byId.values()) {
      if (!TERMINAL.includes((job.lifecycle ?? fromLegacy(job)).state)) activeSnapshots.add(job.id)
    }
    const entries = archives
      ? readTail([...archives.slice(-keepArchives), generation], { remaining: rotationBytes }).flatMap(segment => segment.entries)
      : loadIndex()
    const tails = new Map()
    const cancellations = new Map()
    const orphanKey = entry => JSON.stringify([entry.job, entry.seq])
    const recorded = new Set(entries.filter(entry => entry.event === 'orphan').map(orphanKey))
    const diverged = new Map(entries.filter(entry => entry.event === 'diverged').map(entry => [entry.job, entry]))
    const orphans = []
    for (const entry of entries) {
      if (!isTransition(entry)) continue
      tails.set(entry.job, entry)
      if (entry.to === 'CANCELLED' && entry.actor === 'owner') cancellations.set(entry.job, entry)
    }
    for (const job of byId.values()) {
      const current = job.lifecycle ?? fromLegacy(job)
      const entry = tails.get(job.id)
      const seq = Math.max(current.seq, journalSequences.get(job.id) ?? 0, entry?.seq ?? 0)
      journalSequences.set(job.id, seq)
      const cancel = cancellations.get(job.id)
      if (cancel && !TERMINAL.includes(current.state)) {
        apply(job, { ...cancel, seq, lease: null, attempt: current.attempt })
        onCancel?.(job, cancel)
      } else if (current.seq !== (entry?.seq ?? 0) || (entry && current.state !== entry.to)) {
        const previous = diverged.get(job.id)
        if (previous?.journalSeq !== (entry?.seq ?? null) || previous.journalState !== (entry?.to ?? null) ||
            previous.snapshotSeq !== current.seq || previous.snapshotState !== current.state) {
          append({ event: 'diverged', job: job.id, seq, journalSeq: entry?.seq ?? null, journalState: entry?.to ?? null,
            snapshotSeq: current.seq, snapshotState: current.state, at: new Date(now()).toISOString(), actor: 'recovery' })
        }
      }
    }
    for (const entry of tails.values()) {
      if (byId.has(entry.job) || recorded.has(orphanKey(entry))) continue
      append({ ...entry, event: 'orphan', outcome: 'orphan-recovered', at: new Date(now()).toISOString(), actor: 'recovery' })
      orphans.push(entry)
      onOrphan?.(entry)
    }
    return orphans
  }

  function history(jobId, limit = historyLimit) {
    const budget = { remaining: rotationBytes }
    const loaded = archives ? null : loadIndex(budget)
    const count = Math.min(historyLimit, limit)
    if (count <= 0) return []
    const job = jobs.get(jobId)
    if (job?.history.length) return job.history.slice(-count)
    if (journalFailure) return []
    const cached = archivedHistory.get(jobId)
    if (cached) {
      archivedHistory.delete(jobId)
      archivedHistory.set(jobId, cached)
      return cached.slice(-count)
    }
    const entries = loaded ?? readTail([...archives.slice(-keepArchives), generation], budget).flatMap(segment => segment.entries)
    const tail = entries.filter(entry => entry.job === jobId && isTransition(entry)).slice(-historyLimit)
    archivedHistory.set(jobId, tail)
    if (archivedHistory.size > 32) archivedHistory.delete(archivedHistory.keys().next().value)
    return tail.slice(-count)
  }

  function overviewEntries(ids, includeOrphans) {
    if (!archives) loadIndex()
    const entries = includeOrphans ? Array.from(orphansByJob.values()) : []
    for (const id of ids) {
      const job = jobs.get(id)
      if (!job) continue
      entries.push(...job.errors)
      if (job.output) entries.push(job.output)
    }
    return entries
  }

  return { transition, canTransition, journalPath, read, readAll, history, overviewEntries,
    recordDispatch, recordOutput, recordShutdown, reconcile, claim, renew, expireLeases, legacyStatus }

}

export function setState(job, legacyTarget, ctx = {}) {
  const { lifecycle, onRefused, state, ...transition } = ctx
  if (!lifecycle) throw new Error('A lifecycle journal is required to change job status')
  const target = state ?? fromLegacy({ status: legacyTarget }).state
  try {
    lifecycle.transition(job, target, { ...transition, legacy: legacyTarget })
    return true
  } catch (error) {
    if (!(error instanceof LifecycleRefused)) throw error
    onRefused?.(job, error)
    return false
  }
}
