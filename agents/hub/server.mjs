/**
 * JARVIS agents hub: a queue of tasks for the helper agents (Codex now, others later), their states, and the results.
 *
 * - Listens on a unix socket only (no port). Caddy reaches it for https://jarvis.example.invalid/agents/ behind the site's password;
 *   the bridge reaches it as root. Nothing else on the machine can.
 * - One task runs per agent at a time; the queue is a file, so a restart loses nothing. A task that was running when the
 *   hub restart keeps saved answers and can requeue read-only text work.
 * - It never retries a task on the same agent. A refused sign-in puts the agent on hold until the owner clears it; a limit
 *   rests it until the limit's end (told by the agent, or an hour doubled on each limit in a row, at most a day), after which
 *   it takes tasks again by itself.
 * - Development tasks of the lead developer (Claude, type «code»): the hub picks the helper (Codex or Antigravity) by the kind of
 *   task, its limits and whether it is free, and hands the task to the other one — once each — when one stops on a limit or a
 *   failure. Each task works in its own folder, a copy of only the files Claude gave; Claude reviews and applies the result.
 * - It publishes nothing and does not know the Instagram queue: it makes JPEG files and keeps them. A job made «for the Instagram
 *   queue» (target instagram-photo) only says so: the courier (agents/courier, a separate service without network)
 *   takes its finished pictures to the queue's own channel and writes back here what the queue answered (item.queue).
 */
import { createServer } from 'node:http'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmodSync, chownSync, closeSync, copyFileSync, fsyncSync, openSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, lstatSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENTS, LOCAL_MODELS, byId, descriptorOf, registerAgent } from './agents/index.mjs'
import { statusOf } from './agentState.mjs'
import { codeTimezone, DAILY_UNIT, DAY_TIMEZONE, projectHelper, projectLimits } from './registry.mjs'
import { classifyAttempt, createRegistryStats, safeErrorCode } from './registryStats.mjs'
import { panelJob, panelOverview } from './panelView.mjs'
import { queueFields, phaseOf, nextQueued, expireJob, refreshInboxJob, findRequestJob, canRetryTextFailure, publicForDot, dotAccessNote, dotBackupDenied, textBackup, tryTextAgent, recordTextFailure, useDotBackupMemory, handOffText, recoverJob, recoverLease, queueRetry } from './jobQueue.mjs'
import { backupFor, canBackUp, preferredCriticalHelper, PROJECTS, resolveProject, routeTask, SKIP, skipReason, WRITE_KINDS } from './router.mjs'
import { scoreHelper, visibleHelperStats } from './scoring.mjs'
import { memoryPackOf, memoryRefsOf } from './jobMemory.mjs'
import { createMailFiles } from './mailFiles.mjs'
import { createHubRules, hasRuleFields, RulesBlocked } from './hubRules.mjs'
import { createLifecycle, fromLegacy, LifecycleRefused, MAX_ATTEMPTS, STATES, TERMINAL, setState as transitionState } from './jobLifecycle.mjs'
import { composeTool, createWorkflows, selectTool } from './workflows.mjs'
import { createGraphRunner } from './graphRunner.mjs'
import { createPlanRunner } from './planRunner.mjs'
import { buildProposalTask, PLAN_LIMITS } from './planCheck.mjs'
import { markRunning, buildNodeTask } from './graph.mjs'
import { buildVerifyTask, pickVerifier } from './verify.mjs'
import { CANDIDATE, rememberSubmitted } from './candidates.mjs'
import { hasScope, loadClients } from './clients.mjs'
import { createDot, validProposals } from './agents/dot.mjs'
import { summaryOf, taskPrompt } from './agents/gpt.mjs'
import { DEFAULT_COPY, bannerPrompt, checkCopy, copyWords, guardCaption, guardTheme, imagePrompt, parseCopy } from './images.mjs'
import { holdOver, limitHold } from './agents/limits.mjs'
import { buildReviewInbox, REVIEW_ROOT, ReviewSnapshotError, validateBridgeCodeBody } from './jarvisReview.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DATA = resolve(process.env.HUB_DATA || './data/hub')
const SOCKET = resolve(process.env.HUB_SOCKET || join(DATA, 'hub.sock'))
const MAX_COUNT = Number(process.env.HUB_MAX_COUNT || 10)
const DAILY_IMAGES = Number(process.env.HUB_DAILY_IMAGES || 20)
/** Text tasks of GPT per Moscow day (the same ChatGPT Plus limit as Codex's pictures). */
const DAILY_TEXT = Number(process.env.HUB_DAILY_TEXT || 30)
const TASK_MAX = 2000
const KEEP_JOBS = 200
const FAILS_IN_ROW = 2
/** Development tasks (type code): where Claude puts a task's files before asking, their order of helpers by kind, and day caps. */
const TEAM_IN = join(DATA, 'team-in')
const CODE_KINDS = {
  code: ['codex', 'antigravity'],
  fix: ['codex', 'antigravity'],
  test: ['codex', 'antigravity'],
  review: ['antigravity', 'codex'],
  research: ['antigravity', 'codex'],
  diagnose: ['antigravity', 'codex'],
  // text work that needs no commands: local models lead (agents/local-models.json), Codex backs them up
  analyze: ['antigravity', 'codex'],
  docs: ['codex'],
  text: ['codex'],
}
/** The helpers of a kind in turn: the local models that lead it, the base order, the local models that back it up. */
function kindOrder(kind) {
  if (!Object.hasOwn(CODE_KINDS, kind)) return null
  const lead = LOCAL_MODELS.filter((m) => m.lead?.includes(kind)).map((m) => m.id)
  const backup = LOCAL_MODELS.filter((m) => m.backup?.includes(kind) && !lead.includes(m.id)).map((m) => m.id)
  return [...new Set([...lead, ...CODE_KINDS[kind], ...backup])]
}
const DAILY_CODE = { codex: Number(process.env.HUB_DAILY_CODE_CODEX || 40), antigravity: Number(process.env.HUB_DAILY_CODE_AGY || 60), ...Object.fromEntries(LOCAL_MODELS.map((m) => [m.id, m.dailyCap ?? 300])) }
const configuredReserve = Number(process.env.HUB_CODE_RESERVE || 8)
const CODE_RESERVE = Number.isSafeInteger(configuredReserve) && configuredReserve >= 0 ? configuredReserve : 8
const TEMPORARY_SKIPS = new Set([SKIP.hold, SKIP.limit, SKIP.unavailable, SKIP.reserve])
const CODE_ACTIVE_MAX = 8
const CODE_TASK_MAX = 100_000
/** Where finished pictures may be taken. Only one place exists: the photo queue of Yug-Transfer's Instagram. */
const TARGETS = ['instagram-photo']
/** What the queue answered for a picture, final or not. */
const QUEUE_FINAL = new Set(['added', 'duplicate', 'failed', 'skipped'])
const QUEUE_STATES = new Set([...QUEUE_FINAL, 'retry'])
/**
 * The brand style reference of Yug-Transfer (set by the owner in the panel; the courier keeps this copy equal to it). It goes to
 * Codex with every picture of a job for Yug-Transfer's Instagram, and with nothing else. Never a picture of a job, never queued.
 */
const REF_DIR = join(DATA, 'reference')
const REF_META = join(REF_DIR, 'reference.json')
const REF_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }
const REF_MAX = 10 * 1024 * 1024
function refMeta() {
  try {
    const m = JSON.parse(readFileSync(REF_META, 'utf8'))
    return REF_TYPES[m.type] && existsSync(join(REF_DIR, `current.${REF_TYPES[m.type]}`)) ? m : null
  } catch {
    return null
  }
}
const refFile = (m) => join(REF_DIR, `current.${REF_TYPES[m.type]}`)
/** The job's own copy of the reference, taken when the job was made (a later change does not alter a job half done). */
const jobRef = (j) => (j.reference ? join(DATA, 'jobs', j.id, `reference.${REF_TYPES[j.reference.type]}`) : null)

const STATE_FILE = join(DATA, 'state.json')
const log = (...a) => console.log('[hub]', ...a)
let shuttingDown = false

/** @type {{jobs: any[], agents: Record<string, {hold: null | {kind: string, reason: string, at: string}}>, daily: Record<string, number>}} */
let state = { jobs: [], agents: {}, daily: {}, graphs: [], plans: [] }
try {
  const snapshot = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!isRecord(snapshot) ||
      ('jobs' in snapshot && (!Array.isArray(snapshot.jobs) ||
        !snapshot.jobs.every(job => isRecord(job) && typeof job.id === 'string'))) ||
      ('graphs' in snapshot && (!Array.isArray(snapshot.graphs) ||
        !snapshot.graphs.every(graph => isRecord(graph) && Array.isArray(graph.nodes) && graph.nodes.every(isRecord)))) ||
      ('candidates' in snapshot && (!Array.isArray(snapshot.candidates) || snapshot.candidates.length > CANDIDATE.outbox ||
        !snapshot.candidates.every(item => isRecord(item) && typeof item.id === 'string' &&
          PROJECTS.includes(item.project) && typeof item.fingerprint === 'string' && typeof item.text === 'string' &&
          ['new', 'submitted', 'rejected'].includes(item.status)))) ||
      ('submittedCandidateHashes' in snapshot && (!Array.isArray(snapshot.submittedCandidateHashes) ||
        snapshot.submittedCandidateHashes.length > CANDIDATE.submitted ||
        !snapshot.submittedCandidateHashes.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)))) ||
      ('plans' in snapshot && (!Array.isArray(snapshot.plans) ||
        !snapshot.plans.every(plan => isRecord(plan) && typeof plan.id === 'string' &&
          typeof plan.owner === 'string' && typeof plan.goal === 'string' && PROJECTS.includes(plan.project) &&
          ['proposing', 'checked', 'rejected', 'approved', 'cancelled', 'expired'].includes(plan.status) &&
          (plan.nodes === undefined || (Array.isArray(plan.nodes) && plan.nodes.every(isRecord))) &&
          (!['checked', 'approved'].includes(plan.status) || (Array.isArray(plan.nodes) && isRecord(plan.cost) &&
            typeof plan.proposalText === 'string' && typeof plan.fingerprint === 'string' &&
            Number.isFinite(Date.parse(plan.checkedAt))))))) ||
      ('verifySecret' in snapshot && (typeof snapshot.verifySecret !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot.verifySecret))) ||
      ['agents', 'daily', 'dailyCodeUtc', 'workflowWrites', 'planKeys'].some(key => key in snapshot && !isRecord(snapshot[key]))) {
    throw new Error('Invalid state snapshot')
  }
  state = { ...state, ...snapshot }
} catch (error) {
  if (error.code !== 'ENOENT') {
    console.error('[hub] Cannot load state.json:', error.code ?? (error instanceof SyntaxError ? 'invalid JSON' : error.message))
    if (process.env.HUB_ALLOW_EMPTY_STATE !== '1') process.exit(1)
  }
}

state.verifySecret ??= randomBytes(32).toString('hex')

const dot = process.env.JARVIS_DOT_TOKEN ? createDot({
  data: DATA,
  socket: SOCKET,
  origin: process.env.DOT_CALLBACK_ORIGIN,
  token: process.env.JARVIS_DOT_TOKEN,
  timeout: 900_000,
  production: true,
  prepareClaim(job) {
    try {
      const delivery = beginRules(job, 'dot', 'claim')
      return { task: (delivery.prefix ?? delivery.input)(job.task), context: delivery.input(memoryFor(job, 'dot')) }
    } catch (error) {
      if (!(error instanceof RulesBlocked)) throw error
      return { reason: error.message }
    }
  },
  prepareWebhook(job) {
    if (shuttingDown) return { reason: 'Служба останавливается.' }
    try { return rules.webhook(job) } catch (error) {
      if (!(error instanceof RulesBlocked)) throw error
      return { reason: error.message }
    }
  },
  onWebhook(job, release, attempt, code) {
    if (shuttingDown) return
    try { rules.webhookOutcome(job, release, attempt, code) } catch (error) {
      log('dot webhook journal failed', job.id, attempt, error.code ?? error.message)
    }
  },
  onClaim: saveDotClaim,
  log: (...args) => log(...args),
}) : null
if (dot) registerAgent(dot.agent)
mkdirSync(join(DATA, 'jobs'), { recursive: true, mode: 0o700 })
let outcomeStats
try {
  outcomeStats = createRegistryStats(DATA, { log })
} catch {
  log('registry statistics could not be loaded')
}
const save = () => {
  if (shuttingDown) return
  const tmp = `${STATE_FILE}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flush: true })
  syncDirectory(DATA)
  renameSync(tmp, STATE_FILE)
  // After publication callers must keep the staged work, even if the durability sync fails.
  try { syncDirectory(DATA) } catch (error) {
    log('state snapshot directory sync failed after publication', error.code ?? error.message)
  }
}
function syncDirectory(dir) {
  const directory = openSync(dir, 'r')
  try { fsyncSync(directory) } finally { closeSync(directory) }
}
if (migrateCodexCode(state)) save()
const rules = createHubRules(DATA, { log })
const recoveryWarnings = new Set()
function recoveryWarning(message, error) {
  console.error('[hub]', message, error?.code ?? error?.message ?? '')
  recoveryWarnings.add(message)
}
const lifecycle = createLifecycle(DATA, { rules: () => rules.status(), log: recoveryWarning })
const lifecycleBlocked = 'Журнал переходов недоступен. Запуск приостановлен.'
rules.status()

function setState(job, legacyTarget, ctx = {}) {
  if (shuttingDown) return false
  if (!job.lifecycle && !ctx.initial) {
    if (job.lifecyclePending) {
      if (!initializeJob(job)) return false
    } else if (!setState(job, job.status, {
      ...fromLegacy(job), initial: 'migration', actor: 'recovery', reason: fromLegacy(job).reason ?? 'migration',
    })) return false
  }
  const ok = transitionState(job, legacyTarget, {
    ...ctx, lifecycle,
    onRefused(job, error) {
      log(error.message, job.id, error.cause?.code ?? '')
      if (error.cause) job.lifecycleBlocked = lifecycleBlocked
    },
  })
  if (ok) delete job.lifecycleBlocked
  return ok
}

function initializeJob(job, actor = 'hub') {
  const ok = setState(job, 'queued', { initial: 'created', reason: 'enqueued', actor })
  if (ok) delete job.lifecyclePending
  return ok
}

function readyToRun(job) {
  if (job.lifecyclePending && !job.lifecycle && !initializeJob(job)) return false
  if (['RETRY', 'PAUSED'].includes(job.lifecycle?.state))
    return setState(job, 'queued', { reason: 'ready' })
  return true
}

const attemptOf = job => Math.max(job.attempts ?? 0, (job.lifecycle ?? fromLegacy(job)).attempt)

function attemptsExhausted(job) {
  if (attemptOf(job) < MAX_ATTEMPTS) return false
  if (setState(job, 'failed', { reason: 'attempts-exhausted' })) {
    job.finishedAt = now()
    job.note = 'Достигнут предел попыток.'
    for (const item of job.items) {
      if (['queued', 'running'].includes(item.status)) item.status = 'failed'
    }
    save()
  }
  return true
}

function rulesBlocked(job, reason = rules.status().reason) {
  if ((job.rulesBlocked ?? null) !== (reason ?? null)) {
    if (reason) {
      job.rulesBlocked = reason
      if (job.lifecycle?.state === 'QUEUED') setState(job, 'queued', { state: 'PAUSED', reason: 'rules-blocked' })
    } else delete job.rulesBlocked
    save()
  }
  return Boolean(reason)
}

function beginRules(job, executor, channel) {
  const delivery = rules.prepare(job, executor, channel, save)
  rulesBlocked(job, null)
  return delivery
}

function endRules(job, channel, outcome) {
  if (shuttingDown) return
  const entry = job.ruleDeliveries?.[channel]
  if (!entry) return
  try {
    rules.outcome({ ...entry, job: job.id, channel }, outcome)
    delete job.ruleDeliveries[channel]
  } catch (error) {
    log('rules outcome journal failed', job.id, channel, entry.id ?? entry.delivery, error.code ?? error.message)
  }
}

async function launchWithRules(job, executor, channel, launch) {
  const delivery = beginRules(job, executor, channel)
  let outcome = 'error'
  try {
    const result = await launch(delivery)
    const slot = running.get(executor)
    outcome = slot?.expired ? 'lease-expired' : slot?.cancelled ? 'cancelled'
      : result.rulesBlocked ? 'blocked' : result.ok ? 'done' : result.kind ?? 'failed'
    return result
  } finally {
    endRules(job, channel, outcome)
  }
}

function rulePrompt(delivery, prompt, agent) {
  if (!delivery.block) return { prompt }
  return agent.local || agent.id === 'codex' || agent.id === 'gpt'
    ? { prompt: delivery.input(prompt), instructions: delivery.block }
    : { prompt: delivery.prefix(prompt) }
}

const now = () => new Date().toISOString()
const today = () => new Date().toLocaleDateString('sv', { timeZone: DAY_TIMEZONE })

// Record only controlled metadata, before a result can cause a handoff to another helper.
function recordResult(job, agent, channel, result, { key = '', started = null, slot = null, attempt, phase = 'run' } = {}) {
  if (!outcomeStats || result?.rulesBlocked) return
  try {
    const classified = classifyAttempt(slot?.cancelled ? { kind: 'cancelled' }
      : slot?.expired ? { kind: 'timeout' } : result)
    const category = channel === 'code' ? (Object.hasOwn(CODE_KINDS, job.kind) ? job.kind : 'code')
      : channel === 'text' && agent === 'dot' ? 'research' : channel === 'inbox' ? 'text' : channel
    const durationMs = started === null ? null : Math.max(0, Date.now() - started)
    outcomeStats.recordAttemptOutcome({
      agent, category, ...classified, durationMs,
      eventId: channel === 'workflow-tool' ? JSON.stringify([job.id, key, attempt ?? attemptOf(job), agent, phase])
        : [job.id, agent, channel, attempt ?? attemptOf(job), key].join(':'),
    }, { sync: !shuttingDown })
  } catch {
    log('registry outcome could not be saved')
  }
}

async function observeResult(job, agent, channel, options, call) {
  let result
  try {
    result = await call()
  } catch (error) {
    if (!(error instanceof RulesBlocked)) recordResult(job, agent, channel, { kind: 'failed' }, options)
    throw error
  }
  return result
}

/** The agent's hold, if any; a limit whose rest is over is lifted here (kept as lastLimit: a limit again soon rests longer). */
function holdOf(id, refresh = true) {
  const h = state.agents[id]?.hold ?? null
  if (!refresh) return h && !holdOver(h) ? h : null
  if (!shuttingDown && h && holdOver(h)) {
    state.agents[id] = { hold: null, lastLimit: h }
    save()
    log(`${id}: the limit rest is over (${h.until}); it takes tasks again`)
    return null
  }
  return h
}
/** The hold for what an agent answered: a limit rests until its end, a refused sign-in waits for the owner. */
const holdFor = (id, res) => res.kind === 'limit'
  ? limitHold(res.error, res.detail ?? res.error, state.agents[id]?.lastLimit ?? state.agents[id]?.hold ?? null)
  // a local service that does not answer: ten minutes, then it is tried again (once per task, as always)
  : res.kind === 'down' ? { kind: 'down', reason: res.error, at: now(), until: new Date(Date.now() + 10 * 60_000).toISOString() }
  : { kind: res.kind, reason: res.error, at: now() }

function claimJob(job, holder, options) {
  try {
    const { ok } = lifecycle.claim(job, holder, options)
    if (ok) delete job.lifecycleBlocked
    return ok
  } catch (error) {
    if (!(error instanceof LifecycleRefused)) throw error
    log('Lifecycle claim failed', job.id, error.cause?.code ?? error.code ?? error.message)
    job.lifecycleBlocked = lifecycleBlocked
    return false
  }
}

function recordDispatch(job, executor) {
  try {
    const ok = lifecycle.recordDispatch(job, executor)
    if (ok) delete job.lifecycleBlocked
    return ok
  } catch (error) {
    log('Lifecycle dispatch journal failed', job.id, error.code ?? error.message)
    job.lifecycleBlocked = lifecycleBlocked
    return false
  }
}

function saveDotClaim(job, token) {
  const claimed = claimJob(job, 'dot', { reason: 'dot-claim', leaseMs: 900_000, attempt: attemptOf(job) + 1 })
  if (!claimed) {
    endRules(job, 'claim', 'blocked')
    return false
  }
  job.dotClaim = token
  job.attempts = job.lifecycle.attempt
  try { return saveClaim(job) } catch (error) {
    delete job.dotClaim
    throw error
  }
}

function saveClaim(job) {
  const item = job.items[0]
  const previous = item.status
  item.status = 'running'
  try { save() } catch (error) {
    item.status = previous
    log('rules claim state save failed', job.id, error.code ?? error.message)
    endRules(job, job.agent === 'dot' ? 'claim' : 'inbox', 'save-error')
    throw error
  }
  return true
}

const readAnswer = job => {
  try { return readFileSync(join(DATA, 'jobs', job.id, 'answer.md'), 'utf8') } catch { return null }
}
const running = new Map() // agentId -> {jobId, child, cancelled}

function stopCancelledJob(job) {
  const slot = running.get(job.agent)
  if (slot?.jobId === job.id) {
    slot.cancelled = true
    slot.finishImage?.({ kind: 'cancelled' })
    slot.child?.kill('SIGTERM')
  }
}

function cancelQueuedJob(job, actor, reason, allowReview = false) {
  const review = allowReview && job.lifecycle?.state === 'REVIEW'
  if (!review && !['queued', 'running'].includes(job.status)) return { code: 409, error: 'Задача уже закончена.' }
  const observation = claimedInbox(job)
  if (!setState(job, 'cancelled', { actor, reason }))
    return { code: job.lifecycleBlocked ? 503 : 409, error: job.lifecycleBlocked ?? 'Переход отклонён.' }
  if (observation) recordResult(job, 'chatgpt', 'inbox', { kind: 'cancelled' }, observation)
  endRules(job, 'inbox', 'cancelled')
  delete job.inboxClaim
  job.finishedAt = now()
  delete job.dotClaim
  for (const item of job.items) {
    if (['queued', 'running'].includes(item.status) ||
        (review && ['interrupted', 'waiting-confirmation'].includes(item.status))) item.status = 'cancelled'
  }
  try { save() } finally { stopCancelledJob(job) }
  if (review) log(`job ${job.id}: review cancelled by ${actor}`)
}

try {
  lifecycle.reconcile(state.jobs, { onCancel(job, entry) {
    delete job.inboxClaim
    delete job.dotClaim
    job.finishedAt = entry.at
    for (const item of job.items ?? []) {
      if (['queued', 'running'].includes(item.status) ||
          (entry.from === 'REVIEW' && ['interrupted', 'waiting-confirmation'].includes(item.status))) item.status = 'cancelled'
    }
    stopCancelledJob(job)
  } })
} catch (error) {
  recoveryWarning('Lifecycle journal recovery failed', error)
}

// A completed answer may have made it to disk before the terminal state.
for (const j of state.jobs) {
  Object.assign(j, queueFields(j))
  j.rulesProject ??= j.project ?? 'tech'
  if (j.acceptedAt === undefined && j.agent !== 'dot') j.acceptedAt = j.startedAt ?? null
  if (j.lifecycle) delete j.lifecyclePending
  if (!j.lifecycle && !(j.lifecyclePending ? initializeJob(j, 'recovery') : setState(j, j.status, {
    ...fromLegacy(j), initial: 'migration', actor: 'recovery', reason: fromLegacy(j).reason ?? 'migration',
    ...(j.agent === 'chatgpt' && Number.isFinite(Date.parse(j.acceptedAt))
      ? { at: j.acceptedAt, holder: j.agent } : {}),
  }))) continue
  if (j.lifecycle.state === 'RETRY' && !j.graphVerify) queueRetry(j, now(), setState)
  const at = now()
  const expiredClaim = expiredInbox(j, at)
  recoverJob(j, at, () => readAnswer(j), summaryOf, byId, setState)
  if (expiredClaim && !claimedInbox(j) && j.status !== 'done')
    recordResult(j, 'chatgpt', 'inbox', { kind: 'timeout' }, expiredClaim)
  // A queued handoff persisted by an older hub must pass the same Dot checks before dispatch.
  if (j.status === 'queued' && j.type === 'text' && j.agent === 'dot' && j.tried?.[0]?.agent === 'gpt') {
    if (publicForDot(j.task)) useDotBackupMemory(j)
    else failDotBackup(j, now(), 'recovery')
  }
}
for (const job of state.jobs) {
  if (job.inboxReceipt && ['done', 'failed'].includes(job.status)) endRules(job, 'inbox', job.status)
}
try { rules.reconcile(state.jobs) } catch (error) {
  recoveryWarning('Rules journal recovery failed', error)
}
for (const job of state.jobs) {
  for (const channel of Object.keys(job.ruleDeliveries ?? {})) {
    if (channel === 'inbox' && ((job.status === 'running' && job.inboxClaim) ||
        (job.inboxReceipt && ['done', 'failed'].includes(job.status)))) continue
    endRules(job, channel, 'interrupted')
  }
}
save()

const toolRunning = new Set()

/** A finished picture of a queue job that the queue has not answered for for good yet. */
const awaitingQueue = (j, i) => Boolean(j.target) && j.status !== 'cancelled' && i.status === 'done' && Boolean(i.jpg) && !QUEUE_FINAL.has(i.queue?.state)
/**
 * A job is over for good: its pictures are made (or it stopped) and, for a queue job, the queue has answered for each.
 * Only then is it told to the owner (the bridge's notices) — once: `announcedAt`.
 */
const busyJob = (x) => x.status === 'queued' || x.status === 'running' || (x.status !== 'cancelled' && x.items.some((i) => awaitingQueue(x, i)))
/** How a queue job's pictures stand in the queue: what was added, already there, refused, still on its way. */
function queueSummary(j) {
  if (!j.target) return null
  const done = j.items.filter((i) => i.status === 'done')
  const by = (s) => done.filter((i) => i.queue?.state === s).length
  return { target: j.target, added: by('added'), duplicate: by('duplicate'), failed: by('failed'), skipped: by('skipped'), pending: done.filter((i) => awaitingQueue(j, i)).length }
}

function publicJob(j, hideTask = false) {
  const { state: lifecycleState, attempt, since, reason } = j.lifecycle ?? fromLegacy(j)
  return {
    id: j.id,
    agent: j.agent,
    type: j.type,
    ...(j.research ? { research: true } : {}),
    ...(j.type === 'text' && j.tried ? { tried: j.tried } : {}),
    ...(j.workflow ? { workflow: true, ...(j.workflowWait ? { workflowWait: true, workflowStep: j.workflow.next } : {}) } : {}),
    ...(!hideTask ? { theme: j.theme } : {}),
    count: j.count,
    target: j.target ?? null,
    reference: j.reference ? { sha256: j.reference.sha256 } : null,
    scenes: j.scenes ?? null,
    caption: j.caption ?? null,
    status: j.status,
    lifecycle: { state: lifecycleState, attempt, since, reason: j.lifecycleBlocked ?? reason },
    phase: phaseOf(j),
    acceptedAt: j.acceptedAt ?? null,
    ...queueFields(j),
    settled: !busyJob(j) && j.status !== 'waiting-confirmation',
    notify: Boolean(j.notify),
    announcedAt: j.announcedAt ?? null,
    note: (j.status === 'queued' ? j.rulesBlocked : null) ?? j.note ?? null,
    createdAt: j.createdAt,
    startedAt: j.startedAt ?? null,
    finishedAt: j.finishedAt ?? null,
    by: j.by,
    queue: queueSummary(j),
    // a text task (GPT): what was asked, the answer, its spoken summary and the tools it called
    ...(j.type !== 'code' && j.memoryRefs?.length ? { memoryRefs: j.memoryRefs } : {}),
    ...(j.type === 'text' ? { ...(!hideTask ? { task: j.task } : {}), answer: j.items[0]?.text ?? null, summary: j.items[0]?.summary ?? null, tools: j.items[0]?.tools ?? [], doneBy: j.status === 'done' ? j.doneBy ?? j.agent : null } : {}),
    // a development task of Claude: who tried it in turn, who did it, the helper's report and the notes of one that stopped
    ...(j.route ? { route: { chosen: j.route.chosen, promoted: j.route.promoted, skipped: j.route.skipped, ...(j.route.reasons?.length ? { reasons: j.route.reasons } : {}), handoffs: j.route.handoffs ?? [] } } : {}),
    ...(j.type === 'code' ? { kind: j.kind, readOnly: Boolean(j.readOnly), order: j.order, tried: j.tried, doneBy: j.doneBy ?? null, answer: j.items[0]?.text ?? null, partial: j.partial ?? null, partialWrites: j.partialWrites === true, work: `jobs/${j.id}/work` } : {}),
    items: j.items.map((i) => ({ n: i.n, status: i.status, seconds: i.seconds ?? null, error: i.error ?? null, file: i.jpg ? `jobs/${j.id}/${i.n}.jpg` : null, width: i.width ?? null, height: i.height ?? null, bytes: i.bytes ?? null, queue: i.queue ?? null })),
  }
}

const COORDINATOR_LIMIT = 100
const STUCK_MS = 5 * 60_000
// Free-form failure details can contain task or answer text.
const coordinatorReasons = new Set([
  'created', 'migration', 'enqueued', 'ready', 'agent-hold', 'workflow-wait', 'returned-to-queue',
  'handoff', 'dot-claim', 'result-received', 'renewed-approval', 'action-approval', 'approval-expired', 'expired', 'renewed',
  'lease-expired', 'deadline', 'rules-blocked', 'access', 'parent-cancelled', 'claim-save-error',
  'answer-recovered', 'restart', 'interrupted', 'unknown-outcome', 'attempts-exhausted',
])
const coordinatorReason = reason => coordinatorReasons.has(reason) ? reason : reason ? 'other' : null
const coordinatorError = entry => ({
  job: entry.job, at: entry.at, reason: coordinatorReason(entry.reason),
  error: entry.event === 'violation' ? 'Transition refused' : entry.to === 'TIMEOUT' ? 'Timed out' : 'Execution failed',
})

function coordinatorOverview(seen, includeOrphans) {
  const at = now()
  const current = Date.parse(at)
  const { mode, seq } = rules.status()
  const byState = Object.fromEntries(STATES.map(state => [state, 0]))
  const runningJobs = []
  const stuck = []
  const overdue = []
  const jobsWithRetries = []
  const OWNER_PRIORITY = { 'write-without-result': 0, 'unknown-outcome': 1, orphan: 2, 'rules-blocked': 3, 'attempts-exhausted': 4, 'waiting-confirmation': 5, review: 6 }
  const needsOwner = []
  const unresolvedWrites = new Set(Object.values(state.workflowWrites ?? {})
    .filter(write => write?.status === 'started').map(write => write.jobId))
  const visibleJobs = new Map()
  const recent = []
  const candidates = []
  for (let i = seen.length - 1; i >= 0; i--) {
    const job = seen[i]
    const { state } = job.lifecycle ?? fromLegacy(job)
    byState[state]++
    if (!TERMINAL.includes(state)) candidates.push(job)
    else if (unresolvedWrites.has(job.id)) candidates.push(job) // an unresolved external write is never hidden by the recency cap
    else if (recent.length < KEEP_JOBS) recent.push(job)
  }
  candidates.push(...recent)
  for (const job of candidates.sort((a, b) => a.id.localeCompare(b.id))) {
    const { state, attempt, since, reason, seq } = job.lifecycle ?? fromLegacy(job)
    const row = { id: job.id, agent: job.agent ?? null, type: job.type, project: job.project ?? null,
      state, attempt, since, leaseExpiresAt: job.lease?.expiresAt ?? null,
      executor: job.doneBy ?? job.agent ?? null }
    visibleJobs.set(job.id, { state, seq })
    const executing = state === 'CLAIMED' || state === 'RUNNING'
    if (executing) runningJobs.push(row)
    if (!TERMINAL.includes(state)) {
      if (Date.parse(row.leaseExpiresAt) <= current + STUCK_MS ||
          ((executing || job.lease) && Date.parse(job.lease?.renewedAt ?? since) <= current - STUCK_MS)) stuck.push(row)
      if (Date.parse(job.deadlineAt) < current) overdue.push(row)
    }
    if (state === 'RETRY' || attempt > 1) jobsWithRetries.push(row)
    const writeWithoutResult = TERMINAL.includes(state) && (unresolvedWrites.has(job.id) ||
      Object.values(job.workflowWrites ?? {}).some(write => write?.status === 'started'))
    const ownerReason = writeWithoutResult ? 'write-without-result'
      : reason === 'unknown-outcome' ? reason
      : job.rulesBlocked || job.lifecycleBlocked || reason === 'rules-blocked' ? 'rules-blocked'
      : job.status === 'waiting-confirmation' ? 'waiting-confirmation'
      : state === 'REVIEW' ? 'review'
      : state !== 'COMPLETED' && state !== 'CANCELLED' && attempt >= (job.maxAttempts ?? MAX_ATTEMPTS)
        ? 'attempts-exhausted' : null
    if (ownerReason) needsOwner.push({ job: job.id, reason: ownerReason })
  }
  const stats = visibleHelperStats(seen, current)
  const agents = AGENTS.slice().sort((a, b) => a.id.localeCompare(b.id)).slice(0, COORDINATOR_LIMIT).map(agent => {
    const { id } = agent
    const { quality, speedMs, cost } = scoreHelper({ descriptor: descriptorOf(agent), stats: stats.get(id) }, { now: current })
    const activeJobs = runningJobs.filter(job => job.agent === id).slice(0, COORDINATOR_LIMIT).map(job => job.id)
    const busy = activeJobs.length > 0
    // Helper-wide holds can reflect jobs outside this reader's view.
    return { id, busy, free: !busy, hold: null, activeJobs, score: { quality, speedMs, cost } }
  })
  const errors = []
  const intermediate = new Map()
  let entries = []
  try { entries = lifecycle.overviewEntries(visibleJobs.keys(), includeOrphans) } catch (error) {
    recoveryWarning('Lifecycle journal read failed', error)
  }
  const orphans = new Set()
  let orphansArchived = 0
  for (const entry of entries) {
    if (entry.event === 'orphan') {
      if (includeOrphans) {
        if (TERMINAL.includes(entry.to)) orphansArchived++
        else if (STATES.includes(entry.to)) orphans.add(entry.job)
      }
      continue
    }
    const job = visibleJobs.get(entry.job)
    if (!job) continue
    if (entry.event === 'intermediate') {
      if (job.state === 'RUNNING' && job.seq === entry.seq && Number.isSafeInteger(entry.intermediate?.length)) {
        const { length } = entry.intermediate
        intermediate.set(entry.job, { job: entry.job, note: `Получен промежуточный вывод (${length} байт).`.slice(0, 200),
          length, at: entry.at })
      }
    } else if (typeof entry.at === 'string' && entry.event !== 'diverged' &&
        (entry.error || entry.event === 'violation' || ['FAILED', 'TIMEOUT'].includes(entry.to))) {
      errors.push(coordinatorError(entry))
    }
  }
  for (const job of orphans) needsOwner.push({ job, reason: 'orphan' })
  return {
    at, rules: { mode, seq: seq ?? null }, counts: { byState }, active: runningJobs.slice(0, COORDINATOR_LIMIT), agents,
    stuck: stuck.slice(0, COORDINATOR_LIMIT), overdue: overdue.slice(0, COORDINATOR_LIMIT),
    attempts: { max: MAX_ATTEMPTS, jobsWithRetries: jobsWithRetries.slice(0, COORDINATOR_LIMIT) },
    errors: errors.reverse().sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20),
    intermediate: [...intermediate.values()].sort((a, b) => a.job.localeCompare(b.job)).slice(0, COORDINATOR_LIMIT),
    needsOwner: needsOwner
      // the most dangerous first, so the cap never hides an unresolved external write
      .sort((a, b) => (OWNER_PRIORITY[a.reason] ?? 9) - (OWNER_PRIORITY[b.reason] ?? 9)).slice(0, COORDINATOR_LIMIT),
    orphansArchived,
    warnings: [...recoveryWarnings],
  }
}

/**
 * What can honestly be said about a helper (owner TZ 07.12.2026, §7): a registry entry or a sign-in file is not
 * «available». The verdict rests on facts the hub has — its hold, the sign-in/installation check, its daily cap,
 * and the last REAL job it finished and how. Nothing here calls the helper.
 */
const RESPONDED_MS = 24 * 3600_000
function lastRunOf(id, visibleJob) {
  let last = null
  for (const j of state.jobs) {
    if (!visibleJob(j) || (j.doneBy ?? j.agent) !== id || !j.finishedAt || !['done', 'failed', 'error'].includes(j.status)) continue
    if (!last || j.finishedAt > last.finishedAt) last = j
  }
  return last ? { jobId: last.id, at: last.finishedAt, ok: last.status === 'done', error: last.status === 'done' ? null : String(last.error ?? last.note ?? '').slice(0, 160) } : null
}
function verdictOf(a, { status, st, underCap, hold }, visibleJob) {
  const lastRun = lastRunOf(a.id, visibleJob)
  const when = (iso) => iso ? new Date(iso).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''
  const said = (verdict, verdictText) => ({ verdict, verdictText, lastRun })
  if (st?.error) return said('unverified', `статус не проверен: ${String(st.error).slice(0, 80)}`)
  if (status === 'busy') return said('busy', 'выполняет задачу')
  if (status === 'unknown') return said('unverified', 'статус не проверен: помощник не сообщил ни о входе, ни о доступности')
  if (status === 'limited' || !underCap) return said('limit', `исчерпан лимит${hold?.until ? ` до ${when(hold.until)}` : ' на сегодня'}`)
  if (status === 'unauthorized') return said('auth-error', 'ошибка авторизации: нужен вход')
  if (status === 'unavailable' || status === 'down') return said('unavailable', `временно недоступен${hold?.reason ? `: ${hold.reason}` : ''}`)
  if (a.role === 'primary') return said(status === 'ready' ? 'responding' : 'unverified', status === 'ready' ? 'основная модель, на связи' : 'статус не проверен')
  if (lastRun && !lastRun.ok) return said('integration-fault', `последний запуск ${when(lastRun.at)} завершился ошибкой: ${lastRun.error || 'без описания'}`)
  // within the last 24 h and not in the future (a wrong clock or record must not make a helper «answering»)
  const age = lastRun ? Date.now() - Date.parse(lastRun.at) : NaN
  if (age >= 0 && age <= RESPONDED_MS) return said('responding', `доступен и отвечает: последний успешный запуск ${when(lastRun.at)}`)
  if (status === 'ready') return said('connected', `подключён${lastRun ? `, последний успешный запуск ${when(lastRun.at)}` : ', реальных запусков не было'}; отклик сейчас не проверялся`)
  return said('registered', 'зарегистрирован, подключение не подтверждено')
}

async function agentView(a, visibleJob = () => true) {
  const hold = holdOf(a.id)
  const st = await a.status().catch((e) => ({ error: e.message }))
  const slot = running.get(a.id)
  const job = slot && state.jobs.find(job => job.id === slot.jobId)
  const r = (job?.graph || job?.plan || job?.graphVerify) && !visibleJob(job) ? null : slot
  const queued = state.jobs.filter((j) => j.agent === a.id && j.status === 'queued' && visibleJob(j)).length
  if (a.id === 'chatgpt') return {
    id: a.id, title: a.title, role: a.role, capabilities: a.capabilities, delegation: [],
    routable: false, underCap: true, status: st.state, verdict: 'registered', verdictText: st.note,
    lastRun: lastRunOf(a.id, visibleJob), hold, busy: false, runningJob: null, queued, detail: st,
  }
  const status = statusOf(a, st, { hold, busy: Boolean(r || toolRunning.has(a.slot ?? a.id)) })
  const delegation = a.role === 'executor' && (typeof a.run === 'function' || typeof a.code === 'function') ? a.delegation ?? [] : []
  const underCap = (a.id !== 'gpt' || (state.dailyText?.[today()] ?? 0) < DAILY_TEXT)
    && (a.id !== 'codex' || (state.daily[today()] ?? 0) < DAILY_IMAGES)
    && (a.id !== 'antigravity' || codeToday(a.id) < DAILY_CODE.antigravity)
  const routable = delegation.length > 0 && underCap && ['ready', 'busy'].includes(status)
  const { verdict, verdictText, lastRun } = verdictOf(a, { status, st, underCap, hold }, visibleJob)
  const localLabel = a.local ? descriptorOf(a).label : null
  return { id: a.id, title: localLabel ?? a.title, role: a.role, capabilities: a.capabilities, delegation, routable, underCap, status, verdict, verdictText, lastRun, hold, busy: status === 'busy', runningJob: r && state.jobs.some(job => job.id === r.jobId && visibleJob(job)) ? r.jobId : null, queued, detail: localLabel && st && Object.hasOwn(st, 'model') ? { ...st, model: localLabel } : st, imagesToday: a.id === 'codex' ? (state.daily[today()] ?? 0) : undefined, dailyCap: a.id === 'codex' ? DAILY_IMAGES : undefined, ...(a.id === 'gpt' ? { tasksToday: state.dailyText?.[today()] ?? 0, tasksCap: DAILY_TEXT } : {}), ...(a.id in DAILY_CODE ? { codeToday: codeToday(a.id), codeCap: DAILY_CODE[a.id] } : {}), ...(a.id === 'codex' ? { codeTimezone: codeTimezone(a.id) } : {}) }
}

function registryCounters(agent, codeCap = DAILY_CODE[agent.id]) {
  const counters = []
  const addCounter = (unit, perDay, used, timezone = DAY_TIMEZONE) => {
    if (Number.isSafeInteger(perDay) && perDay >= 0)
      counters.push({ unit, perDay, used, timezone })
  }
  if (codeCap !== undefined) addCounter(DAILY_UNIT.code, codeCap, codeToday(agent.id), codeTimezone(agent.id))
  if (agent.id === 'codex') addCounter(DAILY_UNIT.images, DAILY_IMAGES, state.daily[today()] ?? 0)
  if (agent.id === 'gpt') addCounter(DAILY_UNIT.text, DAILY_TEXT, state.dailyText?.[today()] ?? 0)
  return counters
}

async function registryView(agent) {
  const descriptor = descriptorOf(agent)
  const reported = await Promise.resolve().then(() => agent.status()).catch(() => ({ available: false }))
  const at = Date.now()
  const jobs = state.jobs.filter(job => job.agent === agent.id)
  const slot = descriptor.slot
  const counters = registryCounters(agent)
  const primaryCounter = counters.find(counter => counter.unit === descriptor.limits.unit)
  if (primaryCounter) descriptor.limits.perDay = primaryCounter.perDay
  return projectHelper({
    descriptor, role: agent.role, reported, now: at, storedHold: state.agents[agent.id]?.hold, holdExpired: holdOver,
    load: {
      activeJobs: jobs.filter(job => ['CLAIMED', 'RUNNING'].includes((job.lifecycle ?? fromLegacy(job)).state)).length,
      leases: jobs.filter(job => Date.parse(job.lease?.expiresAt) > at).length,
      slotBusy: slot !== null && (toolRunning.has(slot) || [...running.keys()].some(id => slotOf(byId(id)) === slot)),
    },
    counters, stats: outcomeStats?.helperStats(agent.id), statsAvailable: Boolean(outcomeStats),
  })
}

/**
 * The Instagram banner of Yug-Transfer, 1080×1350, in the approved layout (agents/brand/banner.mjs): Codex's
 * background, the original logo and contacts, and this banner's own texts — fitted, checked for overlaps and the edges. A
 * banner that cannot be drawn is null, and nothing goes to the queue.
 */
const BRAND_DIR = process.env.HUB_BRAND_DIR || join(HERE, '../brand')
const runCmd = (cmd, args, { input = null, ms = 60_000 } = {}) =>
  new Promise((resolve) => {
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: DATA,
      LANG: 'C.UTF-8',
      BRAND_PLAYWRIGHT_MANIFEST: process.env.BRAND_PLAYWRIGHT_MANIFEST ?? '',
      BRAND_CHROME: process.env.BRAND_CHROME ?? '',
      BRAND_LOGO: process.env.BRAND_LOGO ?? '',
      BRAND_PHONE: process.env.BRAND_PHONE ?? '',
      BRAND_SITE: process.env.BRAND_SITE ?? '',
      BRAND_TELEGRAM: process.env.BRAND_TELEGRAM ?? '',
    }
    const c = spawn(cmd, args, { env, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    let out = ''
    c.stdout.on('data', (d) => (out += d))
    c.stderr.on('data', (d) => (out += d))
    const t = setTimeout(() => c.kill('SIGKILL'), ms)
    c.on('error', () => (clearTimeout(t), resolve({ code: -1, out })))
    c.on('close', (code) => (clearTimeout(t), resolve({ code, out })))
    c.stdin?.on('error', () => {})
    if (input !== null) c.stdin.end(input)
  })
async function composeBanner(png, jpg, copy, dir, n) {
  const copyFile = join(dir, `${n}.copy.json`)
  const shot = join(dir, `${n}.banner.png`)
  writeFileSync(copyFile, JSON.stringify(copy), { mode: 0o600 })
  rmSync(shot, { force: true })
  const r = await runCmd('node', [join(BRAND_DIR, 'banner.mjs'), copyFile, png, shot])
  if (r.code !== 0 || !existsSync(shot)) return { bytes: null, why: r.out.replace(/\s+/g, ' ').slice(-240) }
  const j = await runCmd('ffmpeg', ['-v', 'error', '-y', '-i', shot, '-map_metadata', '-1', '-pix_fmt', 'yuvj420p', '-q:v', '2', '-frames:v', '1', jpg])
  rmSync(shot, { force: true })
  return { bytes: j.code === 0 && existsSync(jpg) ? statSync(jpg).size : null, why: j.code === 0 ? '' : 'JPEG не записан' }
}
/** Russian spelling of the copy (hunspell ru_RU, offline). Unknown words, or null when there is no dictionary to ask. */
const KNOWN_WORDS = /^(минивэн|трансфер|юг|онлайн|телеграм)/i
async function misspelled(words) {
  // the words as written (a proper name keeps its capital: «России»); ё as е, as the dictionary has it
  const list = [...new Set(words.map((w) => w.replace(/ё/g, 'е').replace(/Ё/g, 'Е')).flatMap((w) => w.split('-')).filter((w) => w.length > 1))]
  if (!list.length) return []
  const r = await runCmd('hunspell', ['-d', 'ru_RU', '-l'], { input: list.join('\n') + '\n', ms: 15_000 })
  if (r.code !== 0) return null
  return r.out.split('\n').map((w) => w.trim()).filter((w) => w && !KNOWN_WORDS.test(w))
}
/** What recent banners said — so Codex does not say it again. */
function recentCopy(limit = 40) {
  const out = []
  for (const j of [...state.jobs].reverse()) for (const i of [...j.items].reverse()) if (i.copySource === 'codex' && i.copy) out.push(`${i.copy.headline} ${i.copy.plate} — ${i.copy.subtitle}`)
  return out.slice(0, limit)
}

function convertToJpeg(png, jpg) {
  return new Promise((resolve) => {
    // 4:5 .. 1.91:1 is what Instagram takes: a picture outside it is cut to the nearest edge, centred. Metadata is dropped.
    const vf = "crop='if(lt(iw/ih,0.8),iw,if(gt(iw/ih,1.91),ih*1.91,iw))':'if(lt(iw/ih,0.8),iw/0.8,ih)'"
    const tryQ = (q) => {
      const c = spawn('ffmpeg', ['-v', 'error', '-y', '-i', png, '-vf', vf, '-map_metadata', '-1', '-pix_fmt', 'yuvj420p', '-q:v', String(q), '-frames:v', '1', jpg], { stdio: 'ignore' })
      c.on('error', () => resolve(null))
      c.on('close', (code) => {
        if (code !== 0 || !existsSync(jpg)) return resolve(null)
        const b = statSync(jpg).size
        if (b > 7.5 * 1024 * 1024 && q < 12) return tryQ(q + 3)
        resolve(b)
      })
    }
    tryQ(2)
  })
}
const probe = (f) =>
  new Promise((resolve) => {
    const c = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name', '-of', 'csv=p=0', f], { stdio: ['ignore', 'pipe', 'ignore'] })
    let o = ''
    c.stdout.on('data', (d) => (o += d))
    c.on('close', () => {
      const [codec, w, h] = o.trim().split(',')
      resolve({ codec, width: Number(w), height: Number(h) })
    })
    c.on('error', () => resolve(null))
  })

async function runImages(job) {
  const agent = byId(job.agent)
  const dir = join(DATA, 'jobs', job.id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  let fails = 0
  for (const it of job.items) {
    if (it.status !== 'queued') continue
    const slot = running.get(job.agent)
    if (executionExpired(job, slot)) return
    if (slot?.cancelled) {
      it.status = 'cancelled'
      continue
    }
    if ((state.daily[today()] ?? 0) >= DAILY_IMAGES) {
      recordResult(job, agent.id, 'images', { kind: 'local-cap' }, { key: it.n })
      if (!setState(job, 'limit')) return
      job.note = `Дневной предел JARVIS: ${DAILY_IMAGES} картинок. Остальное не запущено.`
      for (const r of job.items) if (r.status === 'queued') r.status = 'skipped'
      return
    }
    it.status = 'running'
    save()
    const png = join(dir, `${it.n}.png`)
    const ref = jobRef(job)
    const withRef = Boolean(ref && existsSync(ref))
    // a job for the Instagram queue is a banner: Codex makes the background, the server lays the brand layer over it
    const prompt = job.target ? bannerPrompt(job.theme, it.n, job.count, job.scenes?.[it.n - 1] ?? '', withRef, recentCopy()) : imagePrompt(job.theme, it.n, job.count, job.scenes?.[it.n - 1] ?? '', withRef)
    const observation = { key: it.n, started: Date.now(), slot, attempt: attemptOf(job) }
    let outcome = { kind: 'failed' }
    try {
      const res = await launchWithRules(job, agent.id, 'image', delivery => {
        slot.finishImage = result => recordResult(job, agent.id, 'images', result, observation)
        return agent.run({ ...rulePrompt(delivery, prompt, agent), outPng: png, images: withRef ? [ref] : [] }, localRunContext(job, slot))
      })
      const expired = executionExpired(job, slot)
      outcome = res.ok ? { kind: 'postprocess' } : res
      if (expired) return
      if (running.get(job.agent)?.cancelled) {
        it.status = 'cancelled'
        continue
      }
      if (!res.ok) {
        it.status = 'failed'
        it.error = res.error
        if (res.kind === 'limit' || res.kind === 'unauthorized') {
          state.agents[job.agent] = { hold: holdFor(job.agent, res) }
          if (!setState(job, res.kind)) return
          job.note = `${res.error} Остальные картинки не запущены, повторов не будет.`
          for (const r of job.items) if (r.status === 'queued') r.status = 'skipped'
          return
        }
        if (++fails >= FAILS_IN_ROW) {
          if (!setState(job, 'failed')) return
          job.note = `${FAILS_IN_ROW} сбоя подряд: ${res.error} Остальное не запущено.`
          for (const r of job.items) if (r.status === 'queued') r.status = 'skipped'
          return
        }
        continue
      }
      fails = 0
      state.daily[today()] = (state.daily[today()] ?? 0) + 1
      const jpg = join(dir, `${it.n}.jpg`)
      // a queue job: the finished banner is <n>.jpg (the only file the courier takes); a failed layer leaves no <n>.jpg at all
      let bytes = null
      if (job.target) {
        // the banner's own copy, written by Codex with the picture; checked; the approved text of the reference if it fails
        let copy = null
        let note = null
        const proposed = parseCopy(res.text)
        const checked = checkCopy(proposed)
        if (checked.ok) {
          const bad = await misspelled(copyWords(checked.copy))
          if (shuttingDown) return
          if (bad && bad.length) note = `орфография: ${bad.slice(0, 5).join(', ')}`
          else copy = checked.copy
        } else note = checked.error
        // what Codex proposed and was not used, kept for a look afterwards
        if (!copy && proposed) it.copyRejected = proposed
        let made = copy ? await composeBanner(png, jpg, copy, dir, it.n) : { bytes: null }
        if (shuttingDown) return
        if (copy && !made.bytes) note = `не уложился в макет: ${made.why}`
        if (!made.bytes) {
          copy = { ...DEFAULT_COPY, benefits: [...DEFAULT_COPY.benefits] }
          it.copySource = 'approved'
          made = await composeBanner(png, jpg, copy, dir, it.n)
          if (shuttingDown) return
        } else it.copySource = 'codex'
        it.copy = copy
        if (note) {
          it.copyNote = note
          log(`job ${job.id} picture ${it.n}: Codex's copy not used (${note}); the approved text`)
        }
        bytes = made.bytes
      } else bytes = await convertToJpeg(png, jpg)
      if (shuttingDown) return
      const info = bytes ? await probe(jpg) : null
      if (executionExpired(job, slot)) return
      const right = info && info.codec === 'mjpeg' && (!job.target || (info.width === 1080 && info.height === 1350))
      if (!bytes || !right) {
        rmSync(jpg, { force: true })
        it.status = 'failed'
        it.error = job.target ? 'Фирменное оформление не наложено: баннер не собран, в очередь не отправлен.' : 'Картинка создана, но не преобразована в JPEG.'
        log(`job ${job.id} picture ${it.n}: ${it.error}`)
        continue
      }
      outcome = res
      Object.assign(it, { status: 'done', seconds: res.seconds, jpg: true, png: true, width: info.width, height: info.height, bytes, usage: res.usage, ...(job.target ? { banner: true } : {}) })
      save()
    } catch (error) {
      if (error instanceof RulesBlocked) outcome = { rulesBlocked: true }
      throw error
    } finally {
      slot.finishImage?.(shuttingDown ? { kind: 'cancelled' } : outcome)
      delete slot.finishImage
    }
  }
  setState(job, job.items.every((i) => i.status === 'done') ? 'done' : running.get(job.agent)?.cancelled ? 'cancelled' : job.items.some((i) => i.status === 'done') ? 'partial' : 'failed',
    { partial: job.items.some(i => i.status === 'done') && job.items.some(i => i.status !== 'done') })
}

function localRunContext(job, slot) {
  let recordedAt = -Infinity
  const heartbeat = () => {
    if (shuttingDown) return
    if (!slot.expired && Date.now() - Date.parse(job.lease?.renewedAt) >= 1000 &&
        lifecycle.renew(job, job.lease.holder)) {
      try { save() } catch (error) { log('lease renewal save failed', job.id, error.code ?? error.message) }
    }
  }
  const onOutput = output => {
    heartbeat()
    const at = Date.now()
    if (shuttingDown || slot.expired || slot.cancelled || at - recordedAt < 60_000 ||
        !(typeof output === 'string' || Buffer.isBuffer(output)) || !output.length) return
    recordedAt = at
    try { lifecycle.recordOutput(job, output) } catch (error) {
      log('intermediate journal write failed', job.id, error.code ?? error.name)
    }
  }
  return { ...((job.plan || job.graphVerify) ? { toolsDisabled: true } : {}), onOutput, onChild(child, spawned = child) {
    if (shuttingDown) {
      child.kill('SIGTERM')
      return
    }
    slot.child = child
    if (slot.expired) {
      child.kill('SIGKILL')
      return
    }
    const started = () => {
      if (shuttingDown || slot.expired) return
      job.acceptedAt ??= now()
      save()
    }
    if (spawned.once && !spawned.pid) spawned.once('spawn', started)
    else started()
    spawned.stdout?.on('data', onOutput)
    spawned.stderr?.on('data', heartbeat)
  } }
}

function writeAnswer(dir, answer) {
  const file = join(dir, 'answer.md')
  writeFileSync(file + '.tmp', answer, { mode: 0o600, flush: true })
  renameSync(file + '.tmp', file)
  syncDirectory(dir)
}

function memoryFor(job, executor) {
  if (!job.memoryPack || ((job.type === 'code' || job.memoryAudience) && job.memoryAudience !== executor)) return ''
  return rules.canReadProject(job, executor) ? job.memoryPack : ''
}

const textBackupHolds = new Map()

async function availableTextBackup(job) {
  if (job.by === 'chatgpt-gateway') return null
  const backup = byId(textBackup(job))
  if (!backup || !rules.canReadProject(job, backup.id)) return null
  const hold = state.agents[backup.id]?.hold
  const cached = textBackupHolds.get(backup.id)
  const at = Date.now()
  if (hold && cached?.hold === hold && cached.until > at) return null
  const activeHold = holdOf(backup.id, false)
  if (activeHold) {
    textBackupHolds.set(backup.id, { hold: activeHold,
      until: Date.parse(activeHold.until) || (Math.floor(at / 60_000) + 1) * 60_000 })
    return null
  }
  textBackupHolds.delete(backup.id)
  const view = await agentView(backup)
  return view.underCap && ['ready', 'busy'].includes(view.status) && rules.canReadProject(job, backup.id) ? backup : null
}

function failDotBackup(job, at, actor = 'hub') {
  if (!setState(job, 'failed', { at, reason: 'access', actor })) return false
  recordTextFailure(job, at, 'access', dotAccessNote)
  Object.assign(job, { finishedAt: at, note: dotAccessNote })
  Object.assign(job.items[0], { status: 'failed', error: dotAccessNote })
  return true
}

async function reassignText(job, kind, reason, expectedStatus) {
  const backup = await availableTextBackup(job)
  if (shuttingDown || job.status !== expectedStatus || (expectedStatus === 'running' && running.get(job.agent)?.cancelled)) return false
  if (expireJob(job, now(), setState)) {
    save()
    return false
  }
  if (dotBackupDenied(job)) {
    if (!failDotBackup(job, now())) return false
  } else if (!backup || !handOffText(job, backup, now(), kind, reason, setState)) return false
  save()
  setImmediate(pump)
  return true
}

/** A text task of GPT: one run, its answer kept in the job (and as answer.md beside it). */
async function runText(job) {
  const agent = byId(job.agent)
  const it = job.items[0]
  const slot = running.get(job.agent)
  if (agent.id === 'gpt' && (state.dailyText?.[today()] ?? 0) >= DAILY_TEXT) {
    recordResult(job, agent.id, 'text', { kind: 'local-cap' }, { key: 'admission' })
    const reason = `Дневной предел JARVIS: ${DAILY_TEXT} заданий GPT.`
    if (await reassignText(job, 'limit', reason, 'running') || shuttingDown || job.status !== 'running') return
    if (slot.cancelled) {
      if (setState(job, 'cancelled')) it.status = 'cancelled'
      return
    }
    recordTextFailure(job, now(), 'limit', reason)
    if (!setState(job, 'limit')) return
    it.status = 'skipped'
    job.note = reason
    return
  }
  const launch = delivery => {
    tryTextAgent(job, now())
    if (!agent.callbackJobs) it.status = 'running'
    save()
    return agent.run(agent.callbackJobs ? { job } : rulePrompt(delivery, taskPrompt(job.task + memoryFor(job, agent.id)), agent),
      agent.callbackJobs ? { onChild(child) {
        slot.child = child
      } } : localRunContext(job, slot))
  }
  let res
  const observation = { started: Date.now(), slot }
  try {
    res = await observeResult(job, agent.id, 'text', observation, () =>
      agent.callbackJobs ? launch() : launchWithRules(job, agent.id, 'text', launch))
  } finally {
    endRules(job, 'claim', slot.expired ? 'lease-expired' : slot.cancelled ? 'cancelled'
      : res?.rulesBlocked ? 'blocked' : res?.ok ? 'done' : res?.kind ?? 'error')
  }
  const expired = executionExpired(job, slot)
  recordResult(job, agent.id, 'text', res, observation)
  if (expired) return
  if (res.rulesBlocked) {
    job.resumeDot = true
    throw new RulesBlocked(res.rulesBlocked)
  }
  if (running.get(job.agent)?.cancelled) {
    if (setState(job, 'cancelled')) it.status = 'cancelled'
    return
  }
  if (!res.ok) {
    const held = ['limit', 'unauthorized'].includes(res.kind)
    if (held) state.agents[job.agent] = { hold: holdFor(job.agent, res) }
    if (expireJob(job, now(), setState)) return
    if (canRetryTextFailure(res.kind)) {
      const expected = job.status
      if (await reassignText(job, res.kind, res.error, expected) || shuttingDown || job.status !== expected) return
    }
    if (slot.cancelled) {
      if (setState(job, 'cancelled')) it.status = 'cancelled'
      return
    }
    if (!setState(job, held ? res.kind : 'failed')) return
    delete job.dotClaim
    if (res.receipt) job.dotReceipt = res.receipt
    recordTextFailure(job, now(), res.kind ?? 'failed', res.error)
    Object.assign(it, { status: 'failed', error: res.error })
    job.note = held ? `${res.error} Повторов не будет.` : res.error
    return
  }
  if (agent.id === 'gpt' && !job.graphVerify) state.dailyText = { [today()]: (state.dailyText?.[today()] ?? 0) + 1 }
  const dir = join(DATA, 'jobs', job.id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeAnswer(dir, res.text)
  if (job.lifecycle?.state === 'CLAIMED' && !setState(job, 'running', { reason: 'result-received' })) return
  if (!setState(job, 'done', { intermediate: res.text })) return
  delete job.dotClaim
  if (res.receipt) job.dotReceipt = res.receipt
  if (res.proposals !== undefined) job.proposals = res.proposals
  Object.assign(it, { status: 'done', seconds: res.seconds, usage: res.usage, text: res.text, summary: summaryOf(res.text), tools: res.tools })
  job.note = null
}

async function workflowInventory(wanted) {
  return Promise.all(AGENTS.map(async a => {
    const view = await agentView(a)
    const tools = a.tools && ['ready', 'busy'].includes(view.status) ? await a.tools(wanted) : []
    return { ...view, tools }
  }))
}

const workflows = createWorkflows({
  state, save, setState, initializeJob,
  isShuttingDown: () => shuttingDown,
  inventory: workflowInventory,
  canLaunch: job => !rulesBlocked(job),
  // the letters' files, kept by their SHA-256 apart from the job state (owner TZ 07.12.2026, item 4)
  files: createMailFiles(join(DATA, 'mail-files')),
  spawnResearch(agentId, task, parent) {
    const agent = byId(agentId)
    return createTextJob(agent, { task, by: 'jarvis', notify: false, research: agent.callbackJobs === true, parent, queue: { project: parent.project ?? 'tech', rulesProject: parent.rulesProject ?? parent.project ?? 'tech' } }).job
  },
  async invoke(agentId, payload, job) {
    const agent = byId(agentId)
    const slot = agent?.slot ?? agentId
    const observation = { started: Date.now(), key: job.workflow?.next ?? 0, phase: 'pre-start',
      attempt: Number.isSafeInteger(payload.attempt) && payload.attempt >= 0 ? payload.attempt : attemptOf(job) }
    if (!agent?.invokeTool || toolRunning.has(slot) || [...running.keys()].some(id => (byId(id)?.slot ?? id) === slot)) {
      const result = { unavailable: true }
      if (!rules.status().reason) recordResult(job, agentId, 'workflow-tool', result, observation)
      return result
    }
    toolRunning.add(slot)
    let blocked
    let cancelled = false
    try {
      const current = rules.status()
      if (current.reason) throw new RulesBlocked(current.reason)
      if (current.mode !== 'off' && agent.invokeRulesError) {
        rules.check(job, agentId)
        const result = { refused: true, error: agent.invokeRulesError }
        recordResult(job, agentId, 'workflow-tool', result, observation)
        return result
      }
      const result = await launchWithRules(job, agentId, 'invoke', delivery =>
        agent.invokeTool({
          ...payload, instructions: delivery.block,
          beforeCall() {
            if (shuttingDown) {
              cancelled = true
              return false
            }
            const current = rules.status()
            blocked = current.reason ?? (current.fingerprint !== delivery.entry?.fingerprint
              ? 'Набор обязательных правил изменился. Ожидается новая попытка.' : null)
            if (!blocked) {
              cancelled = !payload.beforeCall()
              if (!cancelled) observation.phase = 'run'
              return !cancelled
            }
            rulesBlocked(job, blocked)
            return false
          },
        }))
      if (blocked) return { unavailable: true, rulesBlocked: blocked }
      recordResult(job, agentId, 'workflow-tool', cancelled ? { kind: 'cancelled' } : result, observation)
      return result
    } catch (error) {
      if (!(error instanceof RulesBlocked) && !blocked)
        recordResult(job, agentId, 'workflow-tool', { kind: cancelled ? 'cancelled' : 'failed' }, observation)
      if (shuttingDown) return
      if (!(error instanceof RulesBlocked)) throw error
      rulesBlocked(job, error.message)
      return { unavailable: true }
    } finally {
      toolRunning.delete(slot)
      if (!shuttingDown) setImmediate(pump)
    }
  },
  cancelChild(id) {
    const job = state.jobs.find(j => j.id === id)
    if (job?.status === 'queued') {
      if (!setState(job, 'cancelled', { reason: 'parent-cancelled' })) return
      job.finishedAt = now()
      job.items[0].status = 'cancelled'
    }
    const current = job && running.get(job.agent)
    if (current?.jobId === id) {
      current.cancelled = true
      current.child?.kill('SIGTERM')
    }
  },
})

function executionExpired(job, slot) {
  if (shuttingDown || slot?.expired || TERMINAL.includes(job.lifecycle?.state)) return true
  if (job.lease && Date.parse(job.lease.expiresAt) <= Date.now()) {
    watchdog(now())
    return true
  }
  return false
}

function watchdog(at) {
  let changed = false
  for (const job of state.jobs) {
    if (job.status === 'cancelled' || job.lifecycle?.state === 'CANCELLED') continue
    if (job.agent === 'chatgpt') {
      if (refreshChatGPT(job, at)) changed = true
      continue
    }
    if (!job.lease || !(Date.parse(job.lease.expiresAt) <= Date.parse(at))) continue
    const slot = running.get(job.agent)
    const answer = !job.workflow && ['text', 'code'].includes(job.type) ? readAnswer(job) : null
    if (answer !== null) {
      recoverJob(job, at, () => answer, summaryOf, byId, setState)
      if (job.status !== 'done') continue
    } else if (!recoverLease(job, at, setState)) continue
    changed = true
    if (slot?.jobId === job.id) {
      slot.expired = true
      slot.finishImage?.({ kind: 'timeout' })
      slot.child?.kill('SIGKILL')
    }
  }
  if (changed) save()
}

let pumping = false
async function pump() {
  if (shuttingDown) return
  const at = now()
  try { watchdog(at) } catch (error) {
    log('lease watchdog failed', error.code ?? error.message)
    return
  }
  if (pumping) return
  pumping = true
  try {
    const reason = rules.status().reason ?? null
    if (reason) {
      for (const job of state.jobs) if (job.status === 'queued') {
        if (job.graphVerify) failVerifierAdmission(job)
        else rulesBlocked(job, reason)
      }
      return
    }
    let expired = false
    for (const job of state.jobs) {
      if (job.status === 'queued' && job.graphVerify) {
        const id = job.agent ?? job.order?.[0]
        const agent = byId(id)
        if (!agent || !helperAvailable(agent) || !rules.canReadProject(job, job.by) ||
            !rules.canReadProject(job, id) || verifierRemaining(agent) <= CODE_RESERVE ||
            (job.type === 'code' && codeTakeReason(agent, job))) {
          failVerifierAdmission(job)
          continue
        }
      }
      if (job.status === 'queued') rulesBlocked(job, null)
      if (job.agent !== 'chatgpt' && !job.workflow && job.status === 'queued' && expireJob(job, at, setState)) expired = true
    }
    if (expired) save()
    for (const a of AGENTS) {
      if (!(a.run || a.code) || running.has(a.id) || toolRunning.has(a.slot ?? a.id)) continue
      // agents on one sign-in (Codex and GPT: one ChatGPT Plus) never run at the same time
      const slotOf = (x) => x?.slot ?? x?.id
      if ([...running.keys()].some((id) => slotOf(byId(id)) === slotOf(a))) continue
      const hold = holdOf(a.id)
      if (hold) {
        const queuedHere = j => j.agent === a.id && j.status === 'queued' && !j.resumeDot
        const denied = nextQueued(state.jobs, j => queuedHere(j) && dotBackupDenied(j))
        if (denied) {
          failDotBackup(denied, now())
          save()
        }
        const job = nextQueued(state.jobs, j => queuedHere(j) && textBackup(j))
        if (job) await reassignText(job, hold.kind, hold.reason, 'queued')
        if (shuttingDown) return
        const queued = state.jobs.filter(j => queuedHere(j) && !j.workflow && j.lifecycle?.state === 'QUEUED')
        for (const waiting of queued) setState(waiting, 'queued', { state: 'PAUSED', reason: 'agent-hold' })
        if (queued.length) save()
        continue
      }
      const codeJob = codeJobFor(a)
      const job = nextQueued(state.jobs, j => ![...running.values()].some(slot => slot.jobId === j.id) &&
        (j === codeJob || (j.agent === a.id && j.status === 'queued' && !j.workflow)))
      if (!job) continue
      // Older snapshots can contain gateway research previously routed to GPT.
      if (job.by === 'chatgpt-gateway' && job.type === 'text' && a.id !== 'dot') {
        cancelQueuedJob(job, 'hub', 'access')
        continue
      }
      // A child job needs a ready helper; any other non-code job is not started on a helper whose state is unknown
      // (it reported no sign of being signed in or available — codex re-audit 07.12.2026). Code jobs have their own
      // order of helpers and move on to the next one.
      const view = job.parent || job.type !== 'code' ? await agentView(a) : null
      if (shuttingDown) return
      if (job.status !== 'queued') continue
      if (job.graphVerify && (!helperAvailable(a, rules.status().reason) || verifierRemaining(a) <= CODE_RESERVE ||
          !rules.canReadProject(job, job.by) || !rules.canReadProject(job, a.id) || (view && view.status !== 'ready'))) {
        failVerifierAdmission(job)
        continue
      }
      if (rulesBlocked(job)) continue
      if (job.graph && job.type === 'code' && !rules.canReadProject(job, job.by)) {
        cancelQueuedJob(job, 'hub', 'access')
        continue
      }
      if ((job.graph || job.plan || job.graphVerify) && job.type !== 'code') {
        const { skipped } = routeTask(graphTextRouting(job.kind, [a.id], job.priority, job, job.task))
        const reason = !rules.canReadProject(job, job.by) ? SKIP.noRights : skipped[0]?.reason
        if (reason) {
          if (job.graphVerify) failVerifierAdmission(job)
          else if (setState(job, 'failed', { reason })) {
            job.items[0].status = 'failed'
            job.finishedAt = now()
            save()
          }
          continue
        }
      }
      try { rules.check(job, a.id) } catch (error) {
        if (!(error instanceof RulesBlocked)) throw error
        if (job.graphVerify) failVerifierAdmission(job)
        else rulesBlocked(job, error.message)
        continue
      }
      if (expireJob(job, now(), setState)) {
        save()
        continue
      }
      const unavailable = view && (job.parent ? view.status !== 'ready' : view.status === 'unknown'
        || (job.type === 'text' && ['gpt', 'dot'].includes(a.id) && ['down', 'unauthorized', 'limited'].includes(view.status)))
      if (unavailable) {
        if (job.resumeDot && a.id === 'dot') continue
        const reason = view.status === 'unknown' ? 'Исполнитель не сообщил о подключении: статус не проверен, задача не запущена.' : 'Подключение исполнителя недоступно.'
        recordResult(job, a.id, job.type === 'images' ? 'images' : 'text',
          { kind: view.status === 'limited' ? 'limit' : view.status === 'unknown' ? 'unavailable' : view.status },
          { key: 'admission' })
        const reassigned = await reassignText(job, view.status, reason, 'queued')
        if (shuttingDown) return
        if (reassigned || job.status !== 'queued') {
          save()
          continue
        }
        if (job.tried && job.type === 'text') recordTextFailure(job, now(), view.status, reason)
        if (!readyToRun(job) || !setState(job, 'failed')) continue
        job.items[0].status = 'failed'
        job.note = reason
        job.finishedAt = now()
        save()
        continue
      }
      if (job.status !== 'queued' || toolRunning.has(a.slot ?? a.id)) continue
      if (!readyToRun(job) || attemptsExhausted(job)) continue
      // Dot's webhook reserves the slot. The authenticated claim starts the attempt.
      const attempt = a.callbackJobs ? attemptOf(job) : attemptOf(job) + 1
      const dispatched = a.callbackJobs ? recordDispatch(job, a.id) : setState(job, 'running', { executor: a.id, attempt })
      if (!dispatched) {
        if (job.lifecycleBlocked) save()
        continue
      }
      job.attempts = attempt
      running.set(a.id, { jobId: job.id, child: null, cancelled: false })
      if (job.type === 'code') {
        job.agent = a.id
        if (job.handoffAt) job.acceptedAt = null
      }
      if (job.resumeDot) delete job.resumeDot
      if (!a.callbackJobs) job.startedAt = now()
      // Persist the attempt charge and running job together, before invoking the helper.
      if (job.graphVerify) chargeVerifier(job, a)
      save()
      log(`job ${job.id} started on ${a.id}: ${job.type === 'text' ? 'text task' : job.type === 'code' ? `development task (${job.kind})` : `${job.count} image(s)`}`)
      ;(job.type === 'text' ? runText(job) : job.type === 'code' ? runCode(job) : runImages(job))
        .catch((e) => {
          if (executionExpired(job, running.get(a.id))) return
          if (e instanceof RulesBlocked) {
            if (job.graphVerify) return failVerifierAdmission(job)
            if (job.lifecycle?.state !== 'PAUSED' &&
                !setState(job, 'queued', { state: 'PAUSED', reason: 'rules-blocked' })) return
            job.startedAt = null
            if (job.type === 'code') job.agent = null
            for (const item of job.items) if (item.status === 'running') item.status = 'queued'
            rulesBlocked(job, e.message)
            return
          }
          if (!setState(job, 'failed')) return
          job.note = `Внутренняя ошибка: ${String(e?.message ?? e).slice(0, 200)}`
        })
        .finally(() => {
          if (shuttingDown) return
          // A task handed to the next helper is still queued.
          if (job.status !== 'queued' && job.status !== 'running') job.finishedAt = now()
          running.delete(a.id)
          log(`job ${job.id} ${job.status}`)
          const recent = new Set(state.jobs.slice(-KEEP_JOBS))
          const children = new Set(state.jobs.map(j => j.workflow?.child).filter(Boolean))
          for (const graph of state.graphs) {
            for (const node of graph.nodes) if (node.state === 'running') {
              children.add(node.jobId)
              if (node.verifyJobId) children.add(node.verifyJobId)
            }
          }
          for (const plan of state.plans) if (plan.status === 'proposing') children.add(plan.jobId)
          state.jobs = state.jobs.filter((j) => recent.has(j) || children.has(j.id) || (j.requestKey && Date.now() - Date.parse(j.createdAt) < 24 * 3_600_000) || busyJob(j)
            || (j.by === 'chatgpt-gateway' && Date.now() - Date.parse(j.createdAt) < 24 * 3_600_000)
            || j.lifecycle?.state === 'REVIEW' || j.status === 'waiting-confirmation' || (j.notify && !j.announcedAt))
          try { save() } catch (error) {
            log('job state save failed', job.id, error.code ?? error.message)
          }
          if (!job.rulesBlocked && !job.lifecycleBlocked) setImmediate(pump)
        })
    }
  } finally {
    pumping = false
  }
}

/** A text task for GPT: the owner's words, plain text, at most TASK_MAX characters. */

function createTextJob(a, { task, by, notify, research = false, parent, graphNode, graphKind, proposalPlan, verification, memoryRefs = [], memoryPack = '', memoryAudience, backupMemoryRefs = [], backupMemoryPack = '', queue = {}, initialBackup = null, initialFailure = null }) {
  const t = typeof task === 'string' ? task.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim() : ''
  if (t.length < 3) return { error: 'Нужен текст задачи.', code: 400 }
  const maxTask = graphNode ? 40_000 : verification ? 16_000 : proposalPlan ? 6000 : TASK_MAX
  if (t.length > maxTask) return { error: `Задача длиннее ${maxTask} знаков.`, code: 422 }
  const hold = holdOf(a.id)
  const accessDenied = initialFailure && dotBackupDenied({ type: 'text', agent: a.id, task: t })
  if (hold && !initialBackup && !accessDenied) return { error: `${a.title} на паузе: ${hold.reason} ${hold.until ? `Снова доступен с ${hold.until}.` : 'Нужно снять паузу владельцу.'}`, code: 409 }
  if (!initialBackup && !accessDenied && a.id === 'gpt' && (state.dailyText?.[today()] ?? 0) >= DAILY_TEXT) return { error: `Дневной предел ${DAILY_TEXT} заданий GPT исчерпан.`, code: 429 }
  if (state.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length >= 5) return { error: 'В очереди уже пять задач.', code: 429 }
  backupMemoryRefs = memoryRefsOf(backupMemoryRefs)
  backupMemoryPack = memoryPackOf(backupMemoryPack)
  const job = {
    id: `j-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`,
    agent: a.id,
    type: 'text',
    memoryAudience,
    ...(graphNode ? { graph: { id: graphNode.graph.id, node: graphNode.id }, kind: graphKind, readOnly: true } : {}),
    ...(verification ? { graphVerify: { graphId: verification.graph.id, nodeId: verification.node.id }, kind: 'text', readOnly: true } : {}),
    ...(proposalPlan ? { plan: { id: proposalPlan.id }, kind: 'text', readOnly: true } : {}),
    ...(research ? { research: true } : {}),
    theme: t.slice(0, 300),
    task: t,
    count: 1,
    ...(memoryRefsOf(memoryRefs).length ? { memoryRefs: memoryRefsOf(memoryRefs) } : {}),
    ...(memoryRefsOf(memoryRefs).length && memoryPackOf(memoryPack) ? { memoryPack: memoryPackOf(memoryPack) } : {}),
    ...(backupMemoryRefs.length ? { backupMemoryRefs } : {}),
    ...(backupMemoryRefs.length && backupMemoryPack ? { backupMemoryPack } : {}),
    ...(notify === true ? { notify: true } : {}),
    status: 'queued',
    acceptedAt: null,
    by,
    createdAt: now(),
    items: [{ n: 1, status: 'queued' }],
  }
  if (parent) {
    job.parent = parent.id
    job.readOnlyResearch = parent.workflow.steps[parent.workflow.next]?.effect === 'read'
  }
  Object.assign(job, queueFields({ ...job, ...queue }), queue)
  job.rulesProject ??= job.project ?? 'tech'
  if (initialBackup && !rules.canReadProject(job, initialBackup.id)) return { code: 403, error: 'Нет доступа.' }
  if (verification && (verification.node.phase !== 'verifying' || verification.node.verifyJobId))
    return { code: 409, error: 'Проверка уже запрошена.' }
  if (!initializeJob(job)) return { code: 503, error: lifecycleBlocked }
  if (parent) parent.workflow.child = job.id
  if (initialFailure && (accessDenied || initialBackup)) {
    const kind = !hold && initialFailure === 'limit' ? 'local-cap'
      : initialFailure === 'unknown' ? 'unavailable' : initialFailure
    recordResult(job, a.id, 'text', { kind }, { key: 'admission' })
  }
  if (accessDenied) failDotBackup(job, now())
  else if (initialBackup) handOffText(job, initialBackup, now(), initialFailure ?? hold?.kind ?? 'down', hold?.reason ?? 'Выбранный исполнитель сейчас недоступен.', setState)
  // Persist the parent link and queued job together, before the pump can dispatch it.
  if (graphNode && !markRunning(graphNode.graph, graphNode.id, job.id, now()))
    return { code: 409, error: 'Узел уже запущен.' }
  if (proposalPlan?.jobId) return { code: 409, error: 'Предложение уже запрошено.' }
  if (proposalPlan) proposalPlan.jobId = job.id
  if (verification) verification.node.verifyJobId = job.id
  state.jobs.push(job)
  try { save() } catch (error) {
    if (proposalPlan) proposalPlan.jobId = null
    if (verification) delete verification.node.verifyJobId
    // not persisted: nothing is launched, the node returns to pending
    state.jobs.pop()
    if (graphNode) Object.assign(graphNode.graph.nodes.find(n => n.id === graphNode.id), { state: 'pending', jobId: null })
    throw error
  }
  setImmediate(pump)
  return { job }
}

function createJob({ agent, type, theme, count, by, target = null, scenes = null, caption = null, notify = false, task = null, memoryRefs = [], memoryPack = '', backupMemoryRefs, backupMemoryPack, queue, initialBackup, initialFailure }) {
  const a = byId(agent || 'codex')
  if (!a || !a.run) return { error: 'Нет такого исполнителя.', code: 400 }
  if (type === 'text') return a.capabilities.includes('text') ? createTextJob(a, { task, by, notify, memoryRefs, memoryPack, backupMemoryRefs, backupMemoryPack, queue, initialBackup, initialFailure }) : { error: 'Этот агент не выполняет текстовые задачи.', code: 400 }
  if (!a.capabilities.includes('images') && a.capabilities.includes('text')) return { error: 'Этот агент выполняет только текстовые задачи (type: text).', code: 400 }
  if (type !== 'images') return { error: 'Этот агент умеет только: images.', code: 400 }
  if (!a.capabilities.includes('images')) return { error: 'Агент не умеет создавать картинки.', code: 400 }
  const n = Number(count)
  if (!Number.isInteger(n) || n < 1 || n > MAX_COUNT) return { error: `Число картинок: от 1 до ${MAX_COUNT}.`, code: 400 }
  const g = guardTheme(theme)
  if (!g.ok) return { error: g.error, code: 422 }
  if (target !== null && target !== undefined && !TARGETS.includes(target)) return { error: 'Картинки можно передать только в очередь фото Instagram (instagram-photo).', code: 400 }
  // the series concept: one scene per picture, each checked as a theme is
  let sceneList = null
  if (scenes !== null && scenes !== undefined) {
    if (!Array.isArray(scenes) || scenes.length > n || scenes.some((s) => typeof s !== 'string')) return { error: `Сцены серии: список строк, не больше ${n}.`, code: 400 }
    sceneList = []
    for (const s of scenes) {
      const gs = guardTheme(s)
      if (!gs.ok) return { error: `Сцена ${sceneList.length + 1}: ${gs.error}`, code: 422 }
      sceneList.push(gs.theme)
    }
  }
  let text = null
  if (caption !== null && caption !== undefined && caption !== '') {
    if (!target) return { error: 'Подпись нужна только картинкам для очереди Instagram.', code: 400 }
    const gc = guardCaption(caption)
    if (!gc.ok) return { error: gc.error, code: 422 }
    text = gc.caption
  }
  const hold = holdOf(a.id)
  if (hold) return { error: `${a.title} на паузе: ${hold.reason} ${hold.until ? `Снова доступен с ${hold.until}.` : 'Нужно снять паузу владельцу.'}`, code: 409 }
  if ((state.daily[today()] ?? 0) + n > DAILY_IMAGES) return { error: `Дневной предел ${DAILY_IMAGES} картинок: сегодня уже ${state.daily[today()] ?? 0}.`, code: 429 }
  if (state.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length >= 5) return { error: 'В очереди уже пять задач.', code: 429 }
  const job = {
    id: `j-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`,
    agent: a.id,
    type,
    theme: g.theme,
    count: n,
    ...(target ? { target, caption: text ?? '' } : {}),
    ...(sceneList?.length ? { scenes: sceneList } : {}),
    // JARVIS tells the owner by voice when it is over (the bridge's notices); jobs from before this never are
    ...(notify === true ? { notify: true } : {}),
    status: 'queued',
    by,
    createdAt: now(),
    items: Array.from({ length: n }, (_, i) => ({ n: i + 1, status: 'queued' })),
  }
  // a job for Yug-Transfer's Instagram takes the brand style reference as it is now, if the owner set one; others never do
  const ref = target ? refMeta() : null
  if (ref) {
    try {
      const dir = join(DATA, 'jobs', job.id)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      copyFileSync(refFile(ref), join(dir, `reference.${REF_TYPES[ref.type]}`))
      job.reference = { sha256: ref.sha256, type: ref.type }
    } catch (e) {
      log(`job ${job.id}: the reference could not be taken (${e.message}); the usual mode`)
    }
  }
  Object.assign(job, queueFields({ ...job, ...queue }), queue)
  job.rulesProject ??= job.project ?? 'tech'
  if (!initializeJob(job)) return { code: 503, error: lifecycleBlocked }
  state.jobs.push(job)
  save()
  setImmediate(pump)
  return { job }
}

// -- development tasks of the lead developer (Claude): type «code»

function migrateCodexCode(state, now = new Date()) {
  if (state.dailyCodeUtc) return false
  const utc = now.toISOString().slice(0, 10)
  const moscow = now.toLocaleDateString('sv', { timeZone: DAY_TIMEZONE })
  // The old counter kept only one (Moscow) day and another helper may have replaced it after 21:00 UTC,
  // so the UTC day is also rebuilt from the attempts recorded on the jobs: the larger figure wins (never a free attempt).
  const recorded = (state.jobs ?? []).reduce((n, job) => n + (job?.type === 'code' && Array.isArray(job.tried)
    ? job.tried.filter((t) => t?.agent === 'codex' && typeof t.at === 'string' && t.at.startsWith(utc)
      && t.result && !['cancelled', 'expired'].includes(t.result)).length : 0), 0)
  state.dailyCodeUtc = { [utc]: Math.max(state.dailyCode?.[moscow]?.codex ?? 0, state.dailyCode?.[utc]?.codex ?? 0, recorded) }
  return true
}
function codeToday(id, now = new Date()) {
  return id === 'codex' ? state.dailyCodeUtc?.[now.toISOString().slice(0, 10)] ?? 0
    : state.dailyCode?.[now.toLocaleDateString('sv', { timeZone: DAY_TIMEZONE })]?.[id] ?? 0
}
function countCodeAttempt(id, now = new Date()) {
  const count = codeToday(id, now) + 1
  if (id === 'codex') state.dailyCodeUtc = { [now.toISOString().slice(0, 10)]: count }
  else {
    const day = now.toLocaleDateString('sv', { timeZone: DAY_TIMEZONE })
    state.dailyCode = { [day]: { ...state.dailyCode?.[day], [id]: count } }
  }
}
const codeAgents = () => AGENTS.filter((a) => a.delegation?.includes('code') && typeof a.code === 'function')
const slotOf = (a) => a?.slot ?? a?.id
/** Queue eligibility from hub state. A missing hold permits a try; it does not verify provider availability. */
const routingHold = id => holdOf(id, false)

function routingView(agent) {
  const descriptor = descriptorOf(agent)
  const counters = registryCounters(agent, DAILY_CODE[agent.id] ?? (typeof agent.code === 'function' ? 40 : undefined))
  const slot = slotOf(agent)
  const slotBusy = toolRunning.has(slot) || [...running.keys()].some(id => slotOf(byId(id)) === slot)
  return {
    descriptor, hold: routingHold(agent.id),
    status: descriptor.security.includes('region-blocked') ? 'unavailable' : slotBusy ? 'busy' : 'ready',
    limits: projectLimits(descriptor, counters),
    stats: outcomeStats?.helperStats(agent.id),
  }
}

function codeRouting(kind, baseOrder, originalPriority, unavailable = [], job = { project: 'tech', rulesProject: 'tech' }) {
  const views = AGENTS.map(routingView).map(view => unavailable.includes(view.descriptor.id) ? { ...view, status: 'unavailable' } : view)
  const critical = originalPriority === 2 || job.critical === true
  const priority = job.preserveReserve ? 0 : originalPriority
  return { kind, baseOrder, views, priority, critical, allowLocalFallback: job.allowLocalFallback, reserve: CODE_RESERVE, preserveReserve: priority === 0, canReadProject: id => rules.canReadProject(job, id), needTools: job.needTools, now: Date.now() }
}

function codeTakeReason(a, job) {
  if (!a) return SKIP.unavailable
  if (job && !rules.canReadProject(job, a.id)) return SKIP.noRights
  if (holdOf(a.id, false)) return SKIP.hold
  if (a.canRun?.() === false) return SKIP.unavailable
  const remaining = (DAILY_CODE[a.id] ?? 40) - codeToday(a.id)
  if (remaining <= 0) return SKIP.limit
  const priority = job?.preserveReserve ? 0 : job?.priority
  if (priority === 0 && remaining <= CODE_RESERVE) return SKIP.reserve
  return job?.route ? skipReason(routingView(a), { kind: job.kind ?? 'code', priority, reserve: CODE_RESERVE, needTools: job.needTools }) : null
}
const codeCanTake = (a, job) => !codeTakeReason(a, job)
const codeFreeNow = (a, job) => codeCanTake(a, job) && !running.has(a.id) && !toolRunning.has(slotOf(a)) && ![...running.keys()].some((id) => slotOf(byId(id)) === slotOf(a))

function codeBackup(job, failed) {
  if (job.graphVerify || (job.route?.handoffs?.length ?? 0) >= 3) return null
  const tried = job.tried.map(t => t.agent)
  const baseOrder = job.order
  const routing = codeRouting(job.kind ?? 'code', baseOrder, job.priority ?? 1, [], job)
  const views = routing.views.map(view => {
    const id = view.descriptor.id
    return baseOrder.includes(id) && !view.hold && byId(id)?.canRun?.() === false
      ? { ...view, status: 'unavailable' } : view
  })
  const { chosen, reasons } = backupFor({
    ...routing, views,
    ...(job.lockOrder ? { minSample: Infinity } : {}), failed, tried,
  })
  job.backupReasons = reasons ?? []
  return chosen ? byId(chosen) : null
}

/**
 * The development task this helper takes now, if any: the oldest that has it in its order and that it has not tried. A task
 * whose better helper (earlier in its order) is free right now is left to that one — the same pump gives it there.
 */
function codeJobFor(a) {
  if (!a.delegation?.includes('code') || !codeCanTake(a)) return null
  return nextQueued(state.jobs, (j) => {
    if (j.type !== 'code' || j.status !== 'queued' || j.agent) return false
    if (!j.order.includes(a.id) || j.tried.some(t => t.agent === a.id) || !codeCanTake(a, j)) return false
    const handoff = j.route?.handoffs?.at(-1)
    const options = { kind: j.kind ?? 'code', critical: j.priority === 2 || j.critical === true,
      allowLocalFallback: j.allowLocalFallback, now: Date.now() }
    if (!handoff && options.critical && options.allowLocalFallback !== true) {
      if (j.criticalPreferred) return a.id === j.criticalPreferred
      const baseOrder = j.lockOrder ? j.order : kindOrder(options.kind).filter(id => j.order.includes(id))
      const routing = codeRouting(options.kind, baseOrder, j.priority ?? 1, [], j)
      return a.id === preferredCriticalHelper({ ...routing, ...(j.lockOrder ? { minSample: Infinity } : {}) })
    }
    const failed = handoff && options.critical && byId(handoff.from)
    const failedView = failed && routingView(failed)
    const safe = candidate => !handoff || !options.critical || canBackUp(routingView(candidate), failedView, options)
    if (!safe(a)) return false
    const order = handoff ? [handoff.to, ...j.order.filter(id => id !== handoff.to)] : j.order
    const better = order.slice(0, order.indexOf(a.id)).filter(id => !j.tried.some(t => t.agent === id)).map(byId)
    return !better.some(b => b && codeFreeNow(b, j) && safe(b))
  }) ?? null
}

function codePrompt(job, files, agent) {
  const review = job.by === 'jarvis'
    ? 'Проведи только аудит проекта JARVIS по предоставленному снимку. Не меняй файлы и не запускай команды проекта. Ответь по-русски. Начни первую строку ответа с «Кратко: » и в этой строке дай итог в 1–3 предложениях для голосового сообщения владельцу, без ссылок и путей. Далее приведи полный отчёт с выводами, файлами и открытыми вопросами.'
    : ''
  const memory = memoryFor(job, agent.id)
  const notes = !job.memoryPack || memory ? job.partial : null
  const before = job.tried.slice(0, -1)
  const handover = before.length
    ? `\nANOTHER HELPER STARTED THIS TASK AND STOPPED (${before.map((t) => `${t.agent}: ${t.result ?? 'stopped'}`).join('; ')}).\n` +
      'The files may already hold its partial changes. Check their current state and continue from there; do not redo what is done.\n' +
      (notes ? `Its notes:\n${notes.slice(-4000)}\n` : '')
    : ''
  // a local model gets the material before this (agents/ollama.mjs) and the task itself last, in the task's language
  if (agent?.local) {
    const ru = /[а-яё]/i.test(job.task)
    return [
      review,
      job.task,
      handover,
      memory,
      job.outFile ? (ru ? `Весь ответ будет сохранён как файл ${job.outFile}: пиши только его содержимое.` : `Your whole answer will be saved as the file ${job.outFile}: write only its content.`) : '',
    ].filter(Boolean).join('\n\n')
  }
  return [
    review || 'You are a helper engineer on a team led by Claude, the lead developer. Claude gave you one task and only the files it needs.',
    'Rules:',
    '- Work only inside the current directory (a copy of the files). Do not look for or change anything outside it.',
    '- Keep changes minimal and in the existing style. Do not reformat, rename or restructure what the task does not need.',
    '- No package installs, no network downloads, no git commits.',
    job.readOnly ? '- READ-ONLY task: change no files.' : '- Edit the files in place; create new files only if the task needs them.',
    ...(review ? [] : [
      job.verify ? `- Verify with: ${job.verify}` : '- If a test or check can be run here, run it.',
      '- Finish with a short report in English, at most 20 lines: what you changed (file names), how you verified it and the result, what is left open or uncertain. Do not paste whole files.',
    ]),
    handover,
    ...(memory ? [memory] : []),
    `Kind of task: ${job.kind}`,
    `Files given (${files.length}): ${files.slice(0, 200).join(', ')}${files.length > 200 ? ', …' : ''}`,
    '',
    'TASK:',
    job.task,
  ].join('\n')
}

// Compare the staged worktree before and after a failed write attempt, without following symlinks.
function codeWorkDigest(work) {
  const digest = createHash('sha256')
  function visit(path) {
    const stat = lstatSync(path)
    digest.update(JSON.stringify([path, stat.mode]))
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name))
    } else if (stat.isSymbolicLink()) {
      digest.update(JSON.stringify(readlinkSync(path)))
    } else if (stat.isFile()) {
      digest.update(createHash('sha256').update(readFileSync(path)).digest())
    } else throw new Error('Unsupported worktree entry')
  }
  try {
    visit(work)
    return digest.digest('hex')
  } catch (error) {
    // a work directory that does not exist is an empty tree, not an unknown one
    if (error?.code === 'ENOENT' && !existsSync(work)) return 'absent'
    return null
  }
}

/** One helper's run of a development task; on a limit or a failure, the task goes to the next helper that has not tried it. */
async function runCode(job) {
  const agent = byId(job.agent)
  const it = job.items[0]
  const slot = running.get(job.agent)
  const dir = join(DATA, 'jobs', job.id)
  const work = join(dir, 'work')
  let files = []
  try {
    files = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).files.map((f) => f.path)
  } catch {}
  const observation = { started: Date.now(), slot }
  const writes = !job.readOnly && WRITE_KINDS.includes(job.kind ?? 'code')
  let before
  const unknown = { kind: 'unknown-outcome' }
  const res = await observeResult(job, agent.id, 'code', observation, () =>
    launchWithRules(job, agent.id, 'code', async delivery => {
      if (writes) before = codeWorkDigest(work)
      job.tried.push({ agent: agent.id, at: now() })
      it.status = 'running'
      save()
      if (before === null) return unknown
      const input = {
        ...rulePrompt(delivery, codePrompt(job, files, agent), agent),
        work, last: join(dir, `last-${agent.id}.txt`), readOnly: job.readOnly, outFile: job.outFile,
        // a graph node is a short read-only answer: a local model must not ramble for minutes
        ...((job.graph || job.graphVerify) ? { maxTokens: 700 } : {}),
      }
      const context = localRunContext(job, slot)
      try {
        return await agent.code(input, context)
      } catch (error) {
        if (shuttingDown) throw error
        if (writes) return unknown
        return { ok: false, kind: 'failed', error: 'Ошибка запуска помощника.' }
      }
    }))
  const expired = executionExpired(job, slot)
  recordResult(job, agent.id, 'code', res, observation)
  if (expired) return
  const attempt = job.tried.at(-1)
  Object.assign(attempt, { seconds: res.seconds ?? null, result: res.ok ? 'done' : res.kind, ...(res.ok ? {} : { error: res.error }) })
  if (running.get(job.agent)?.cancelled) {
    if (setState(job, 'cancelled')) it.status = 'cancelled'
    return
  }
  // what a helper did counts against its day, done or not
  if (!job.graphVerify && before !== null) countCodeAttempt(agent.id)
  const after = writes && before !== null ? codeWorkDigest(work) : null
  if (!shuttingDown && (res === unknown || (writes && after === null))) {
    job.partialWrites = true
    attempt.partialWrites = true
    attempt.result = 'unknown-outcome'
    if (!setState(job, 'interrupted', { state: 'REVIEW', reason: 'unknown-outcome' })) return
    job.note = 'Сервис не подтвердил изменение. Автоматического повтора не будет.'
    Object.assign(it, { status: 'interrupted', error: job.note })
    return
  }
  if (res.ok) {
    if (state.agents[agent.id]?.lastLimit) state.agents[agent.id] = { hold: null }
    writeAnswer(dir, res.text ?? '')
    if (!setState(job, 'done', { intermediate: res.text, partial: false })) return
    Object.assign(it, { status: 'done', seconds: res.seconds, usage: res.usage, text: res.text })
    job.doneBy = agent.id
    job.note = null
    return
  }
  if (writes && before !== after) {
    job.partialWrites = true
    attempt.partialWrites = true
  }
  // what it wrote before it stopped goes with the task: the next helper continues, it does not start over
  if (res.text) job.partial = `${job.partial ? `${job.partial}\n\n` : ''}[${agent.id}] ${res.text}`.slice(-8000)
  // a limit rests it; a refused sign-in or Google refusing the account waits for the owner — asking again would change nothing
  if (['limit', 'unauthorized', 'ineligible', 'down'].includes(res.kind)) state.agents[agent.id] = { hold: holdFor(agent.id, res) }
  const next = codeBackup(job, agent.id)
  if (next) {
    const reasons = job.backupReasons ?? []
    const at = now()
    if (!setState(job, 'queued', { state: 'RETRY', at, reason: 'handoff', intermediate: res.text })) return
    job.handoffAt = at
    job.agent = null
    job.route ??= { chosen: null, promoted: null, skipped: [], at: now() }
    const reason = safeErrorCode(res.kind ?? 'failed')
    job.route.handoffs = [...(job.route.handoffs ?? []), { from: agent.id, to: next.id, reason, at, ...(reasons.length ? { reasons } : {}) }]
    it.status = 'queued'
    job.note = `${res.error} Задача передана: ${next.title}.`
    log(`job ${job.id}: ${agent.id} stopped (${res.kind}); handed to ${next.id}`)
    return
  }
  if (!setState(job, res.kind === 'limit' ? 'limit' : 'failed')) return
  it.status = 'failed'
  it.error = res.error
  job.note = `${res.error} Других доступных помощников нет: задачу выполняет Claude.`
}

function planCodeRoute(kind, { prefer, only, readOnly, needTools, priority = 1, project = 'tech', preserveReserve, critical, allowLocalFallback } = {}) {
  const validTool = tool => typeof tool === 'string' && /^[a-z][a-z0-9.-]{0,63}$/.test(tool)
  if (needTools !== undefined && typeof needTools !== 'boolean' &&
      !(Array.isArray(needTools) ? needTools.every(validTool) : validTool(needTools)))
    return { error: 'Некорректное поле needTools.', code: 400 }
  const known = codeAgents().map((a) => a.id)
  const asked = Array.isArray(only) ? only.filter((id) => known.includes(id)) : null
  if (asked && !asked.length) return { error: 'Нет таких помощников.', code: 400 }
  let order = kindOrder(kind).filter((id) => known.includes(id) && (!asked || asked.includes(id)))
  if (typeof prefer === 'string' && order.includes(prefer)) order = [prefer, ...order.filter((id) => id !== prefer)]
  // Qwen (local 3B) only for simple work Claude chose it for (owner TZ 06.12.2026): explicitly named, a simple kind,
  // no code changes — and never as a fallback for anything else, sensitive work included.
  const qwenChosen = prefer === 'qwen' || (asked?.includes('qwen') ?? false)
  const qwenSimple = ['analyze', 'docs', 'text', 'research'].includes(kind) && (readOnly === true || ['docs', 'text'].includes(kind))
  if (!qwenChosen || !qwenSimple) order = order.filter((id) => id !== 'qwen')
  if (!order.length) return { error: 'Нет помощника, которому можно поручить эту задачу.', code: 400 }
  const unavailable = order.filter(id => !routingHold(id) && byId(id).canRun?.() === false)
  const routing = codeRouting(kind, order, priority, unavailable, { project, rulesProject: project, needTools, preserveReserve, critical, allowLocalFallback })
  // An explicit choice of the caller (prefer / only) is never reordered by statistics.
  const lockOrder = typeof prefer === 'string' || Boolean(asked)
  const options = { ...routing, ...(lockOrder ? { minSample: Infinity } : {}) }
  const routed = routeTask(options)
  const strict = routing.critical && routing.allowLocalFallback !== true
  const preferred = strict ? preferredCriticalHelper(options) : null
  if (strict) {
    const ready = routed.order.includes(preferred) && routing.views.find(view => view.descriptor.id === preferred)?.status !== 'busy'
    routed.chosen = ready ? preferred : null
    if (routed.promoted !== preferred) routed.promoted = null
    routed.reasons = routed.reasons.filter(({ id, reason }) => id === preferred || reason === SKIP.tools)
  }
  const views = order.map(id => ({
    id, canTake: strict ? routed.chosen === id : routed.order.includes(id), hold: routingHold(id),
    today: codeToday(id), cap: DAILY_CODE[id] ?? 40, signedIn: !unavailable.includes(id),
  }))
  const timedHolds = new Set(routed.skipped.filter(({ id, reason }) => reason === SKIP.hold && routingHold(id)?.until).map(({ id }) => id))
  const deferred = routed.skipped.filter(({ id, reason }) => TEMPORARY_SKIPS.has(reason) && !timedHolds.has(id))
  const available = routed.order.slice()
  order = order.filter(id => timedHolds.has(id) || routed.order.includes(id))
    .map(id => timedHolds.has(id) ? id : available.shift())
    .concat(deferred.map(({ id }) => id))
  if (preferred) order = [preferred, ...order.filter(id => id !== preferred)]
  if (!order.length || (strict && !preferred)) return { error: 'Нет помощника, подходящего для этого вида задачи.', code: 400, routed }
  // Reserve-only deferrals are admitted so the task can wait for the next daily window.
  if (!strict && !routed.chosen && (routing.priority !== 0 || !routeTask({ ...routing, priority: 1 }).chosen)) return { error: 'Нет доступного помощника: все на лимите, без входа или исчерпали дневной предел. Задачу выполняет Claude.', code: 503, helpers: views, routed }
  return { order, routed, helpers: views, lockOrder, preferred }
}

/** A code task with its files staged in team-in/<inbox>/ (work/, manifest.json, task.md). */
function createCodeJob(body, by = 'claude', queue = {}, graphNode = null, verification = null) {
  if (verification && (verification.node.phase !== 'verifying' || verification.node.verifyJobId))
    return { code: 409, error: 'Проверка уже запрошена.' }
  const kind = typeof body.kind === 'string' ? body.kind : 'code'
  if (!kindOrder(kind)) return { error: `Вид задачи: ${Object.keys(CODE_KINDS).join(', ')}.`, code: 400 }
  if (typeof body.inbox !== 'string' || !/^[0-9a-f]{24}$/.test(body.inbox)) return { error: 'Нужна папка задачи (inbox).', code: 400 }
  const inbox = join(TEAM_IN, body.inbox)
  let task = ''
  let manifest
  try {
    task = readFileSync(join(inbox, 'task.md'), 'utf8').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim()
    manifest = JSON.parse(readFileSync(join(inbox, 'manifest.json'), 'utf8'))
    if (!statSync(join(inbox, 'work')).isDirectory()) throw new Error('no work')
  } catch {
    return { error: 'Папка задачи не найдена или неполна.', code: 400 }
  }
  if (hasRuleFields(manifest)) return { error: 'Поля обязательных правил запрещены.', code: 400 }
  if (task.length < 10) return { error: 'Нужен текст задачи.', code: 400 }
  if (task.length > CODE_TASK_MAX) return { error: `Задача длиннее ${CODE_TASK_MAX} знаков.`, code: 422 }
  const plan = planCodeRoute(kind, { ...body, priority: queue.priority, preserveReserve: queue.preserveReserve, allowLocalFallback: queue.allowLocalFallback, project: queue.project ?? body.project })
  if (plan.error) return plan
  const { order, routed, helpers, lockOrder, preferred } = plan
  if (state.jobs.filter((j) => j.type === 'code' && (j.status === 'queued' || j.status === 'running')).length >= CODE_ACTIVE_MAX)
    return { error: `Уже ${CODE_ACTIVE_MAX} задач разработки в работе.`, code: 429 }
  const id = `j-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`
  const dir = join(DATA, 'jobs', id)
  const verify = typeof body.verify === 'string' ? body.verify.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300) : ''
  const outFile = typeof body.out === 'string' && /^[\w.\/-]{1,120}$/.test(body.out) && !body.out.split('/').includes('..') && !body.out.startsWith('/') ? body.out : null
  if (body.out !== undefined && !outFile) return { error: 'Имя файла результата: относительный путь из букв, цифр, . _ - /.', code: 400 }
  const memoryRefs = memoryRefsOf(body.memoryRefs)
  const memoryPack = memoryPackOf(body.memoryPack)
  const memoryAudience = body.memoryAudience === undefined ? preferred ?? routed.chosen : body.memoryAudience
  const job = {
    id,
    agent: null,
    type: 'code',
    kind,
    readOnly: body.readOnly === true,
    ...(body.critical === true ? { critical: true } : {}),
    ...(memoryRefs.length ? { memoryRefs } : {}),
    ...(memoryRefs.length && memoryPack ? {
      memoryPack,
      memoryAudience: typeof memoryAudience === 'string' && byId(memoryAudience) ? memoryAudience : null,
    } : {}),
    project: queue.project ?? body.project,
    ...(verify ? { verify } : {}),
    ...(outFile ? { outFile } : {}),
    theme: task.slice(0, 300),
    task,
    order,
    ...(lockOrder ? { lockOrder } : {}),
    ...(preferred ? { criticalPreferred: preferred } : {}),
    ...(body.needTools !== undefined ? { needTools: body.needTools } : {}),
    route: { chosen: routed.chosen, promoted: routed.promoted, skipped: routed.skipped.slice(0, 64), reasons: routed.reasons.slice(0, 64), at: now() },
    ...(graphNode ? { graph: { id: graphNode.graph.id, node: graphNode.id } } : {}),
    ...(verification ? { graphVerify: { graphId: verification.graph.id, nodeId: verification.node.id } } : {}),
    tried: [],
    count: 1,
    status: 'queued',
    by,
    ...(by === 'jarvis' ? { notify: true } : {}),
    createdAt: now(),
    items: [{ n: 1, status: 'queued' }],
  }
  Object.assign(job, queueFields({ ...job, ...queue }), queue)
  job.rulesProject ??= job.project ?? 'tech'
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  renameSync(join(inbox, 'work'), join(dir, 'work'))
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 })
  writeFileSync(join(dir, 'task.md'), task, { mode: 0o600 })
  if (!initializeJob(job)) {
    renameSync(join(dir, 'work'), join(inbox, 'work'))
    rmSync(dir, { recursive: true, force: true })
    return { code: 503, error: lifecycleBlocked }
  }
  // A graph node and its job are persisted together, before the pump can dispatch the job.
  const undoStaging = () => {
    try { renameSync(join(dir, 'work'), join(inbox, 'work')) } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
  if (graphNode && !markRunning(graphNode.graph, graphNode.id, job.id, now())) {
    undoStaging()
    return { code: 409, error: 'Узел уже запущен.' }
  }
  if (verification) verification.node.verifyJobId = job.id
  state.jobs.push(job)
  try {
    syncDirectory(dir)
    syncDirectory(join(DATA, 'jobs'))
    save()
  } catch (error) {
    if (verification) delete verification.node.verifyJobId
    state.jobs.pop()
    if (graphNode) Object.assign(graphNode.graph.nodes.find(n => n.id === graphNode.id), { state: 'pending', jobId: null })
    undoStaging()
    throw error
  }
  setImmediate(pump)
  rmSync(inbox, { recursive: true, force: true })
  return { job, helpers }
}

const send = (res, code, body, type = 'application/json') => {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(data)
}

// The socket is shared with the helpers. A caller name must be backed by a credential.
const graphExecutors = ['gpt', 'qwen', 'dot', 'codex']

function graphTextRouting(kind, order, priority, job, task, hasInputs) {
  const unavailable = order.filter(id => byId(id)?.canRun?.() === false)
  const routing = codeRouting(kind, order, priority, unavailable, job)
  const views = routing.views.map(view => {
    const id = view.descriptor.id
    if ((job.preserveReserve && verifierRemaining(byId(id)) <= CODE_RESERVE) ||
        (id === 'gpt' && (state.dailyText?.[today()] ?? 0) >= DAILY_TEXT))
      return { ...view, limits: { ...view.limits, limitedCategories: [kind] } }
    return view
  })
  return {
    ...routing, views,
    canReadProject: id => routing.canReadProject(id) && (id !== 'dot' || (!hasInputs && publicForDot(task))),
  }
}

function launchGraphText(node, inputs, graph) {
  const kind = node.kind === 'analysis' ? 'analyze' : node.kind
  const queue = { project: graph.project, rulesProject: graph.project, priority: node.priority, ...(node.urgent ? { preserveReserve: true } : {}) }
  const task = buildNodeTask(node, inputs, randomBytes(6).toString('hex'))
  if (!rules.canReadProject(queue, graph.owner)) return { error: SKIP.noRights }
  // 'auto', gpt and dot answer as text jobs; an explicit qwen or codex takes read-only work as a code job (docs/analyze/review/research) with an empty snapshot.
  if (['qwen', 'codex'].includes(node.executor)) {
    const ckind = { text: 'docs', docs: 'docs', review: 'review', analyze: 'analyze', research: 'research' }[kind]
    return launchGraphCode({ task, kind: ckind, executor: node.executor, graph, node, queue })
  }
  const eligible = graphExecutors.filter(id => {
    const agent = byId(id)
    return agent?.run && agent.capabilities?.includes('text')
  })
  const order = node.executor === 'auto' ? [...new Set([...kindOrder(kind), ...eligible])].filter(id => eligible.includes(id))
    : eligible.filter(id => id === node.executor)
  const { chosen, skipped } = routeTask(graphTextRouting(kind, order, node.priority, queue, task, node.deps?.length > 0))
  if (!chosen) return { error: skipped.length ? skipped.map(s => `${s.id}:${s.reason}`).join(',').slice(0, 150) : `no-executor:${node.executor}` }
  const agent = byId(chosen)
  try {
    if (rules.status().reason) return { error: 'rules-blocked' }
    rules.check(queue, chosen)
  } catch (error) {
    if (!(error instanceof RulesBlocked)) throw error
    return { error: 'rules-blocked' }
  }
  const result = createTextJob(agent, {
    task, by: graph.owner, research: agent.callbackJobs === true, queue,
    graphNode: { graph, id: node.id }, graphKind: kind,
  })
  return result.job ? { jobId: result.job.id } : { error: String(result.code) }
}

function launchGraphCode({ task, kind, executor, graph, node, queue, verification }) {
  const inbox = randomBytes(12).toString('hex')
  const idir = join(TEAM_IN, inbox)
  try {
    mkdirSync(join(idir, 'work'), { recursive: true, mode: 0o700 })
    writeFileSync(join(idir, 'task.md'), task.length >= 10 ? task : `${task}          `, { mode: 0o600 })
    writeFileSync(join(idir, 'manifest.json'), JSON.stringify({ files: [] }), { mode: 0o600 })
  } catch { return { error: 'inbox-error' } }
  const explicit = { prefer: executor, only: [executor] }
  let result
  try {
    result = createCodeJob({ kind, inbox, readOnly: true, project: graph.project, ...explicit }, graph.owner,
      queue, verification ? null : { graph, id: node.id }, verification)
  } finally {
    if (!result?.job) rmSync(idir, { recursive: true, force: true })
  }
  return result.job ? { jobId: result.job.id } : { error: String(result.error ?? result.code).slice(0, 150) }
}

function graphJobView(id) {
  const job = state.jobs.find(j => j.id === id)
  if (!job) return null
  const lifecycle = job.lifecycle ?? fromLegacy(job)
  return {
    final: TERMINAL.includes(lifecycle.state), ok: lifecycle.state === 'COMPLETED', queued: ['QUEUED', 'RETRY', 'PAUSED'].includes(lifecycle.state),
    result: job.items[0]?.text, reason: lifecycle.reason ?? job.status, executor: job.doneBy ?? job.agent ?? (job.graphVerify ? job.order?.[0] : undefined),
  }
}

const graphs = createGraphRunner({
  state, save, now, launchText: launchGraphText, launchVerify: launchGraphVerify, verifyNonce, jobView: graphJobView, nudge: () => setImmediate(pump),
  canReadProject: (job, id) => rules.canReadProject(job, id),
  cancelJob(id) {
    const job = state.jobs.find(j => j.id === id && (j.graph || j.graphVerify))
    if (job) cancelQueuedJob(job, 'owner', 'graph-cancelled')
  },
})
function planContext(project, planId, verifyingGraphId) {
  const { mode, seq, reason } = rules.status()
  const reserved = {}
  const reserveAttempts = (id, cost) => { reserved[id] = (reserved[id] ?? 0) + cost }
  for (const plan of state.plans) {
    if (plan.id === planId || plan.status !== 'checked' || Date.now() - Date.parse(plan.checkedAt) >= PLAN_LIMITS.ttlMs) continue
    for (const [id, cost] of Object.entries(plan.cost)) reserveAttempts(id, cost)
  }
  const runningPlans = state.graphs.filter(graph => /^plan-p-[a-f0-9-]+$/.test(graph.key) &&
    ['running', 'paused', 'cancelling'].includes(graph.status) && graph.id !== verifyingGraphId && graph.key !== `plan-${planId}`)
  for (const graph of runningPlans) {
    for (const node of graph.nodes) {
      if (['pending', 'running'].includes(node.state)) reserveAttempts(node.executor, PLAN_LIMITS.retryFactor)
    }
  }
  const verifierReservations = []
  for (const graph of runningPlans) {
    if (graph.status === 'cancelling') continue
    // An active plan can spend its own reservation. Use the same budget basis as its verifier launch.
    const otherReservations = { ...reserved }
    for (const node of graph.nodes) {
      if (['pending', 'running'].includes(node.state)) otherReservations[node.executor] -= PLAN_LIMITS.retryFactor
    }
    const facts = verifierFacts(graph.project, otherReservations)
    for (const node of graph.nodes) {
      if (!node.verify || node.verifyWaived === true || !['pending', 'running'].includes(node.state)) continue
      const producer = graphJobView(node.jobId)?.executor ?? node.executor
      const linked = node.verifyJobId && graphJobView(node.verifyJobId)
      const verifier = linked?.executor ?? pickVerifier(producer, facts)
      if (verifier) verifierReservations.push(verifier)
    }
  }
  for (const verifier of verifierReservations) reserveAttempts(verifier, PLAN_LIMITS.retryFactor)

  const job = { project, rulesProject: project }
  const executors = {}
  for (const id of graphExecutors) {
    const agent = byId(id)
    if (!agent) continue
    const { descriptor } = routingView(agent)
    const code = id === 'codex' || id === 'qwen'
    const kinds = ['text', 'docs', 'review', 'analysis', 'research'].filter(kind => {
      const category = kind === 'analysis' ? 'analyze' : code && kind === 'text' ? 'docs' : kind
      return descriptor.categories.includes(category) &&
        (!code || (kindOrder(category)?.includes(id) && (id !== 'qwen' || kind !== 'review')))
    })
    const remaining = verifierRemaining(agent)
    executors[id] = {
      ready: helperAvailable(agent, reason) && Boolean(code ? agent.code : agent.run) && kinds.length > 0,
      canRead: rules.canReadProject(job, id),
      remaining: remaining === Infinity ? null : remaining - (reserved[id] ?? 0),
      kinds,
    }
  }
  return { project, executors, verifiers: verifierFacts(project, reserved), reserve: CODE_RESERVE, rules: { mode, seq, reason } }
}

function helperAvailable(agent, reason = rules.status().reason) {
  const { descriptor, status, hold } = routingView(agent)
  return !reason && (status === 'ready' || status === 'busy') && !hold &&
    descriptor.execution.mode === 'auto' && agent.canRun?.() !== false
}

function verifierRemaining(agent) {
  const unit = agent.id === 'gpt' ? DAILY_UNIT.text : DAILY_UNIT.code
  return routingView(agent).limits.daily?.find(limit => limit.unit === unit)?.remaining ??
    (agent.id === 'dot' ? 40 - codeToday(agent.id) : Infinity)
}

function failVerifierAdmission(job) {
  if (!setState(job, 'failed', { reason: 'verify-unavailable' })) return
  job.items[0].status = 'failed'
  job.finishedAt = now()
  save()
}

function chargeVerifier(job, agent) {
  if (job.verifyCharged) return
  if (agent.id === 'gpt') {
    const day = today()
    state.dailyText = { [day]: (state.dailyText?.[day] ?? 0) + 1 }
  } else countCodeAttempt(agent.id)
  job.verifyCharged = true
}

function pendingHelperJobs(id) {
  return state.jobs.filter(job => (job.agent === id || (job.type === 'code' && !job.agent && job.order?.[0] === id)) &&
    ['queued', 'running'].includes(job.status) && !job.verifyCharged).length
}

function verifierFacts(project, reserved) {
  const job = { project, rulesProject: project }
  return Object.fromEntries(graphExecutors.flatMap(id => {
    const agent = byId(id)
    if (!agent) return []
    const { descriptor } = routingView(agent)
    const canVerify = id === 'qwen' ? agent.code && agent.delegation?.includes('code') &&
      descriptor.categories.includes('docs') && kindOrder('docs').includes(id)
      : agent.run && agent.capabilities?.includes('text') && descriptor.categories.includes('text') && !agent.callbackJobs
    return [[id, {
      ready: Boolean(canVerify && helperAvailable(agent, rules.status().reason) &&
        verifierRemaining(agent) - (reserved[id] ?? 0) - pendingHelperJobs(id) > CODE_RESERVE),
      canRead: rules.canReadProject(job, id),
    }]]
  }))
}

function verifyNonce(graph, node) {
  return createHmac('sha256', Buffer.from(state.verifySecret, 'hex'))
    .update(`${graph.id}|${node.id}|${node.jobId}`).digest('hex').slice(0, 16)
}

function launchGraphVerify({ graph, node, result }) {
  const producer = graphJobView(node.jobId)?.executor
  const queue = { project: graph.project, rulesProject: graph.project, priority: node.priority, ...(node.urgent ? { preserveReserve: true } : {}) }
  if (!producer || !rules.canReadProject(queue, graph.owner)) return { error: 'verify-unavailable' }
  const verifier = pickVerifier(producer, planContext(graph.project, undefined, graph.id).verifiers)
  if (!verifier) return { error: 'verify-unavailable' }
  try { rules.check(queue, verifier) } catch (error) {
    if (!(error instanceof RulesBlocked)) throw error
    return { error: 'verify-unavailable' }
  }
  const { task, tooLong } = buildVerifyTask({ goal: node.goal, criteria: node.criteria, result, nonce: verifyNonce(graph, node) })
  if (tooLong) return { error: 'verify-unavailable' }
  const verification = { graph, node }
  if (verifier === 'qwen') {
    const created = launchGraphCode({ task, kind: 'docs', executor: verifier, graph, node, queue, verification })
    return created.jobId ? created : { error: 'verify-unavailable' }
  }
  const created = createTextJob(byId(verifier), { task, by: graph.owner, queue, verification })
  return created.job ? { jobId: created.job.id } : { error: 'verify-unavailable' }
}

function launchPlanProposal(plan, refine) {
  const queue = { project: plan.project, rulesProject: plan.project }
  const agent = byId('gpt')
  if (!agent?.capabilities.includes('text') || !rules.canReadProject(queue, plan.owner) ||
      !rules.canReadProject(queue, agent.id) || rules.status().reason) return { error: 'proposal-failed' }
  try { rules.check(queue, agent.id) } catch (error) {
    if (!(error instanceof RulesBlocked)) throw error
    return { error: 'proposal-failed' }
  }
  const labels = { text: 'текст', docs: 'документы', review: 'ревью', analysis: 'анализ', research: 'исследования' }
  const { executors, reserve } = planContext(plan.project, plan.id)
  if ((executors.gpt?.remaining ?? 0) - pendingHelperJobs('gpt') <= reserve) return { error: 'proposal-failed' }
  const catalog = Object.entries(executors).filter(([, facts]) => facts.ready && facts.canRead)
    .map(([id, facts]) => `${id} — ${byId(id).role}, ${facts.kinds.map(kind => labels[kind]).join(', ')}`).join('; ')
  const task = buildProposalTask({ goal: plan.goal, catalog, refine })
  const result = createTextJob(agent, { task, by: plan.owner, queue, proposalPlan: plan })
  return result.job ? { jobId: result.job.id } : { error: result.error }
}

const plans = createPlanRunner({
  state, save, now, graphs, launchProposal: launchPlanProposal, jobView: graphJobView,
  context: planContext, nudge: () => setImmediate(pump),
  canReadProject: (job, id) => rules.canReadProject(job, id),
  cancelJob(id) {
    const job = state.jobs.find(j => j.id === id && j.plan)
    if (job) cancelQueuedJob(job, 'owner', 'proposal-timeout')
  },
})
plans.recoverOnStart()
graphs.recoverOnStart()

function tickGraphs() {
  if (shuttingDown) return
  try { graphs.tick() } catch (error) {
    log('graph tick failed', error.code ?? error.name)
  }
  try { plans.tick() } catch (error) {
    log('plan tick failed', error.code ?? error.name)
  }
}

function hasGraphFields(body) {
  const pending = [body]
  while (pending.length) {
    const value = pending.pop()
    if (!value || typeof value !== 'object') continue
    for (const [key, child] of Object.entries(value)) {
      if (key === 'graph' || key === 'parentGraph' || key === 'graphVerify' || key === 'plan' || key === 'parentPlan') return true
      pending.push(child)
    }
  }
  return false
}

async function handleGraphRequest(req, res, path, client, can, recheck, checkEmptyAction, deny) {
  const route = /^\/api\/graphs\/(g-[a-f0-9-]+)(?:\/(cancel|pause|resume|urgent|announced|result))?$/.exec(path)
  const control = req.method === 'POST' && ['cancel', 'pause', 'resume', 'urgent'].includes(route?.[2])
  const scope = control ? 'graphs:control' : 'graphs:create'
  if (!['claude', 'bridge'].includes(client) || !can(scope)) return deny()
  const announceOnly = /[?&]pending=announce(?:&|$)/.test(req.url ?? '') || route?.[2] === 'announced'
  if (announceOnly && !can('notices')) return deny() // told-state is the notifier's, like for jobs
  if (req.method === 'GET') {
    if (path === '/api/graphs') return send(res, 200, { graphs: /[?&]pending=announce(?:&|$)/.test(req.url ?? '')
      ? graphs.pendingAnnouncements(client) : graphs.list(client) })
    const graph = route && (route[2] === 'result' ? graphs.result(route[1], client) : !route[2] && graphs.get(route[1], client))
    if (graph) return send(res, 200, graph)
  }
  if (req.method === 'POST' && path === '/api/graphs') {
    const parts = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 32768) return send(res, 413, { error: 'Слишком длинный запрос.' })
      parts.push(chunk)
    }
    if (!recheck(scope)) return deny()
    let body
    try { body = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch {
      return send(res, 400, { error: 'Нужен JSON.' })
    }
    if (hasRuleFields(body)) return send(res, 400, { error: 'Поля обязательных правил запрещены.' })
    if (hasGraphFields(body)) return send(res, 400, { error: 'Поля связи с графом запрещены.' })
    if (typeof body?.requestKey === 'string' && body.requestKey.startsWith('plan-'))
      return send(res, 400, { error: 'Ключи с префиксом plan- зарезервированы.' })
    if (Array.isArray(body?.nodes) && body.nodes.some(node => ['qwen', 'codex'].includes(node?.executor)) &&
        (!can('jobs:code') || !recheck('jobs:code'))) return deny()
    const { code, graph, error } = graphs.create(body, client)
    return send(res, code, error ? { error } : graph)
  }
  if (req.method === 'POST' && route?.[2] && route[2] !== 'result') {
    if (!await checkEmptyAction(scope)) return
    if (announceOnly && !recheck('notices')) return deny()
    const [, id, action] = route
    const graph = action === 'cancel' ? graphs.get(id, client) && graphs.cancel(id) : graphs[action](id, client)
    if (graph) return send(res, 200, graph)
    if (graph === false) return send(res, 409, {
      error: action === 'cancel' ? 'Граф уже завершён.' : 'Действие недоступно в текущем состоянии графа.',
    })
  }
  return send(res, 404, { error: 'Нет такого графа.' })
}

async function handlePlanRequest(req, res, path, client, can, recheck, deny) {
  const scope = 'plans:create'
  if (!['claude', 'bridge'].includes(client) || !can(scope)) return deny()
  const route = /^\/api\/plans\/(p-[a-f0-9-]+)(\/approve|\/cancel)?$/.exec(path)
  if (req.method === 'GET') {
    if (path === '/api/plans') return send(res, 200, { plans: plans.list(client) })
    const plan = route && !route[2] && plans.get(route[1], client)
    if (plan) return send(res, 200, plan)
  }
  const create = path === '/api/plans'
  const offer = path === '/api/plans/voice-offer'
  const decision = path === '/api/plans/voice-decision'
  if (req.method === 'POST' && (create || offer || decision || route?.[2])) {
    const parts = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 16 * 1024) return send(res, 413, { error: 'Слишком длинный запрос.' })
      parts.push(chunk)
    }
    if (!recheck(scope)) return deny()
    let body
    try { body = !size && !create ? {} : JSON.parse(Buffer.concat(parts).toString('utf8')) } catch {
      return send(res, 400, { error: 'Нужен JSON.' })
    }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return send(res, 400, { error: 'Нужен JSON-объект.' })
    if (hasRuleFields(body)) return send(res, 400, { error: 'Поля обязательных правил запрещены.' })
    if (hasGraphFields(body)) return send(res, 400, { error: 'Поля связи с графом или планом запрещены.' })
    if (offer) {
      const result = plans.voiceOffer(body, client)
      return send(res, result.id ? 200 : 409, result)
    }
    const authorize = scope => can(scope) && recheck(scope)
    if (decision) {
      if (body.decision === 'approve' && !authorize('graphs:create')) return deny()
      const { code, reason, error, plan, graph, replay } = plans.voiceDecision(body, client, authorize)
      if (reason) return send(res, code, { reason })
      if (error) return send(res, code, { error, ...(plan ? { violations: plan.violations } : {}) })
      return send(res, code, graph ? { plan, graph, ...(replay ? { replay } : {}) } : plan)
    }
    if (create || route[2] === '/approve') {
      if (!create && !authorize('graphs:create')) return deny()
      const { code, plan, graph, error } = create ? plans.create(body, client)
        : plans.approve(route[1], client, authorize)
      if (error) return send(res, code, { error, ...(plan ? { violations: plan.violations } : {}) })
      return send(res, code, graph ? { plan, graph } : plan)
    }
    if (plans.get(route[1], client)) {
      const plan = plans.cancel(route[1])
      return plan ? send(res, 200, plan) : send(res, 409, { error: 'План недоступен для отмены.' })
    }
  }
  return send(res, 404, { error: 'Нет такого плана.' })
}

async function handleCandidateRequest(req, res, url, caller, can, recheck, deny) {
  const scope = 'memory:propose'
  if (caller.id !== 'claude' || caller.job || !can(scope)) return deny()
  const canRead = ({ project }) => rules.canReadProject({ project, rulesProject: project }, caller.id)
  if (req.method === 'GET' && url.pathname === '/api/candidates') {
    const project = url.searchParams.get('project')
    const candidates = state.candidates.filter(item => (!project || item.project === project) && canRead(item))
      .slice(-50).reverse()
    return send(res, 200, { candidates })
  }
  const route = /^\/api\/candidates\/(c-[a-f0-9]{12})\/handled$/.exec(url.pathname)
  if (req.method === 'POST' && route) {
    const parts = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 4096) return send(res, 413, { error: 'Слишком длинный запрос.' })
      parts.push(chunk)
    }
    if (!recheck(scope)) return deny()
    let body
    try { body = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch {
      return send(res, 400, { error: 'Нужен JSON.' })
    }
    if (!['submitted', 'rejected'].includes(body?.status))
      return send(res, 400, { error: 'Укажите статус submitted или rejected.' })
    const item = state.candidates.find(candidate => candidate.id === route[1] && canRead(candidate))
    if (item) {
      if (item.status === 'new') {
        const submitted = state.submittedCandidateHashes
        item.status = body.status
        if (item.status === 'submitted') state.submittedCandidateHashes = rememberSubmitted(submitted ?? [], item.fingerprint)
        try { save() } catch (error) {
          item.status = 'new'
          state.submittedCandidateHashes = submitted
          throw error
        }
      }
      return send(res, 200, item)
    }
  }
  return send(res, 404, { error: 'Нет такого кандидата.' })
}

function canReadJobProject(job, client, keyed = true) {
  // plan/graph/verifier jobs are the owner's and reached only with an individual key, never through the legacy shared token
  return !(job.graph || job.plan || job.graphVerify) || (keyed && job.by === client && rules.canReadProject(job, client))
}

// A graph node belongs to the graph owner, so the rule above hides it from the helper it was given to. Dot alone, with its
// own key, may read a node assigned to it. Only a node with no earlier nodes: their results are the owner's own material,
// and a word filter cannot tell whether such a text may leave the server.
function dotGraphNode(job) {
  if (job.agent !== 'dot' || !job.graph || job.plan || job.graphVerify || !publicForDot(job.task)) return false
  const node = state.graphs.find(g => g.id === job.graph.id)?.nodes.find(n => n.id === job.graph.node)
  return !!node && !node.deps?.length
}

const registry = loadClients(process.env.HUB_CLIENTS || './config-agents/clients.json')
const legacyScopes = new Map([
  ['bridge', ['jobs:read', 'jobs:create', 'jobs:code', 'jobs:cancel', 'agents:resume', 'workflows', 'notices', 'view']],
  ['claude', ['jobs:read', 'jobs:create', 'jobs:code', 'jobs:cancel', 'view']],
  ['courier', ['deliveries', 'reference:write']],
])
const legacyEnabled = process.env.HUB_LEGACY_TOKEN !== '0'
const legacyWarnings = new Map()
const CALLER_HASH_FILE = process.env.HUB_CALLER_HASH || join(HERE, 'caller-token.sha256')
const callerHash = (() => {
  if (!legacyEnabled) return null
  try {
    const hex = readFileSync(CALLER_HASH_FILE, 'utf8').trim()
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null
  } catch { return null }
})()

function clientOf(req, recheck = false) {
  const id = req.headers['x-jarvis-client']
  if (id === undefined) return undefined
  const key = req.headers['x-jarvis-key']
  const token = req.headers['x-jarvis-hub-token']
  if (key === undefined && callerHash && legacyScopes.has(id) && typeof token === 'string'
      && timingSafeEqual(createHash('sha256').update(token).digest(), callerHash)) {
    const at = Date.now()
    if (at - (legacyWarnings.get(id) ?? -Infinity) >= 600_000) {
      legacyWarnings.set(id, at)
      console.warn(`[hub] legacy caller token used by ${id}`)
    }
    // Registry grants and legacy role ceilings must both allow the action.
    const entry = registry.legacyClient(id, at, recheck)
    if (!entry) return null
    return { id, scopes: legacyScopes.get(id).filter(scope => hasScope(entry, scope)) }
  }
  const result = registry.authenticate({ id, key, recheck })
  return result.ok ? result.client : null
}

function claimedInbox(job) {
  if (job.agent !== 'chatgpt' || !job.lease || !['CLAIMED', 'RUNNING'].includes(job.lifecycle?.state ?? fromLegacy(job).state))
    return null
  const started = Date.parse(job.startedAt)
  return { attempt: attemptOf(job), started: Number.isFinite(started) ? started : null }
}

function expiredInbox(job, at) {
  return Date.parse(job.lease?.expiresAt) <= Date.parse(at) ? claimedInbox(job) : null
}

function refreshChatGPT(job, at, checkRules = true) {
  if (checkRules && job.status === 'queued' && rules.status().reason) return false
  const observation = expiredInbox(job, at)
  if (!refreshInboxJob(job, at, setState)) return false
  if (observation && !claimedInbox(job)) recordResult(job, 'chatgpt', 'inbox', { kind: 'timeout' }, observation)
  if (job.ruleDeliveries?.inbox && job.status !== 'running') endRules(job, 'inbox', 'expired')
  return true
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://hub')
    const path = url.pathname
    if (shuttingDown) return send(res, 503, { error: 'Служба останавливается.' })
    if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true })
    const deny = () => send(res, 403, { error: 'Нет доступа.' })
    // The old Dot gateway authenticates with its own bearer, only on the MCP route.
    const namedLegacyDot = path === '/mcp' && legacyEnabled && req.headers['x-jarvis-client'] === 'dot'
      && req.headers['x-jarvis-key'] === undefined && dot?.acceptsLegacy(req)
    const caller = namedLegacyDot ? undefined : clientOf(req)
    const client = caller?.id
    if (caller === null) return send(res, 403, { error: 'Нет доступа.' })
    // The panel's key is answered here and only here: two reads, nothing else — whatever other scopes it were given.
    if (client === 'panel' || hasScope(caller, 'panel:read') || path.startsWith('/api/panel')) {
      if (!caller || typeof req.headers['x-jarvis-key'] !== 'string' || !hasScope(caller, 'panel:read') || req.method !== 'GET' || !/^\/api\/panel(\/|$)/.test(path)) return send(res, 403, { error: 'Нет доступа.' })
      if (path === '/api/panel') {
        const ordinary = (job) => !(job.graph || job.plan || job.graphVerify)
        const agents = await Promise.all(AGENTS.map((a) => agentView(a, ordinary)))
        return send(res, 200, panelOverview(state.jobs, agents, new Date().toISOString()))
      }
      const one = /^\/api\/panel\/jobs\/(j-\d{8}-[0-9a-f]{6})$/.exec(path)
      const job = one && state.jobs.find((j) => j.id === one[1])
      return job ? send(res, 200, panelJob(job)) : send(res, 404, { error: 'Нет такой задачи.' })
    }
    if (path === '/mcp' && dot) {
      const actsForDot = client === 'dot-gateway' && hasScope(caller, 'mcp:dot') && caller.actFor?.includes('dot')
      if (!actsForDot && (caller !== undefined || !legacyEnabled)) return send(res, 403, { error: 'Нет доступа.' })
      return await dot.handle(req, res, send,
        (id) => state.jobs.find(job => job.id === id &&
          rules.canReadProject(job, 'dot') && (canReadJobProject(job, 'dot') || (actsForDot && dotGraphNode(job)))),
        () => shuttingDown || running.get('dot')?.cancelled || running.get('dot')?.expired, actsForDot,
        () => {
          if (shuttingDown) return false
          if (!actsForDot) return true
          const current = clientOf(req, true)
          return hasScope(current, 'mcp:dot') && current.actFor?.includes('dot')
        })
    }
    if (!client || client === 'dot-gateway') return deny()
    const mutating = req.method === 'POST'
    // A page of another site cannot add this header without our allowing it: the cross-site cases fail here.
    if ((mutating || req.method === 'DELETE') && req.headers.origin && req.headers.origin !== 'https://jarvis.example.invalid') return deny()
    const keyed = typeof req.headers['x-jarvis-key'] === 'string'
    const permits = (current, scope) => hasScope(current, scope) && (scope !== 'graphs:control' ||
      (keyed && current.kind !== 'job' && !current.job && ['claude', 'bridge'].includes(current.id)))
    const can = (scope) => permits(caller, scope)
    const canReadJobs = can('view') || can('jobs:read')
    const jobForCaller = job => publicJob(job, client === 'chatgpt-gateway' || (!can('view') && job.agent === 'chatgpt'))
    // only the owner-side clients see ordinary jobs of other clients; any other registry client sees its own jobs
    const visible = (job) => canReadJobProject(job, client, keyed) && (client === 'chatgpt-gateway' || !['ui', 'bridge', 'claude', 'courier'].includes(client) ? job.by === client
      : client !== 'bridge' || job.by !== 'claude')
    const visibleNotice = job => visible(job) || (canReadJobProject(job, client, keyed) && client === 'bridge' && job.agent === 'chatgpt' && job.notify)
    const findVisibleJob = (id) => state.jobs.find((job) => job.id === id && visible(job))
    const recheck = (scope) => !shuttingDown && permits(clientOf(req, true), scope)
    const checkEmptyAction = async (scope) => {
      const parts = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 4096) {
          send(res, 413, { error: 'Слишком длинный запрос.' })
          return false
        }
        parts.push(chunk)
      }
      if (!recheck(scope)) {
        deny()
        return false
      }
      let body
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch {}
      if (hasRuleFields(body)) {
        send(res, 400, { error: 'Поля обязательных правил запрещены.' })
        return false
      }
      return true
    }

    const inboxAction = /^\/api\/inbox\/(j-\d{8}-[0-9a-f]{6})\/(claim|result)$/.exec(path)
    if ((req.method === 'GET' && path === '/api/inbox') || (mutating && inboxAction)) {
      if (client !== 'chatgpt-gateway' || !can('inbox')) return deny()
      if (!inboxAction) {
        const at = now()
        let changed = false
        const jobs = []
        for (const job of state.jobs) {
          if (job.agent !== 'chatgpt' || !rules.canReadProject(job, 'chatgpt') || !canReadJobProject(job, client)) continue
          if (refreshChatGPT(job, at)) changed = true
          if (job.status === 'queued') {
            const { id, createdAt, deadlineAt } = job
            jobs.push({ id, createdAt, deadlineAt })
          }
        }
        if (changed) save()
        return send(res, 200, { jobs })
      }
      const [, id, action] = inboxAction
      const parts = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > (action === 'claim' ? 4096 : 300_000))
          return send(res, 413, { error: 'Слишком длинный запрос.' })
        parts.push(chunk)
      }
      if (shuttingDown) return send(res, 503, { error: 'Служба останавливается.' })
      if (!recheck('inbox')) return deny()
      const unavailable = () => send(res, 404, { error: 'Нет такой задачи.' })
      const job = state.jobs.find(j => j.id === id && j.agent === 'chatgpt' && rules.canReadProject(j, 'chatgpt') && canReadJobProject(j, client))
      if (!job) return unavailable()
      const at = now()
      let body
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch {}
      const invalid = () => send(res, 400, { error: 'Некорректный запрос.' })
      if (hasRuleFields(body)) return invalid()
      if (action === 'claim') {
        if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).length) return invalid()
        if (refreshChatGPT(job, at)) save()
        if (job.status !== 'queued' || attemptsExhausted(job)) return send(res, 200, { claimed: false })
        let delivery
        try {
          delivery = beginRules(job, 'chatgpt', 'inbox')
        } catch (error) {
          if (!(error instanceof RulesBlocked)) throw error
          rulesBlocked(job, error.message)
          return send(res, 200, { claimed: false, reason: error.message })
        }
        const claim = randomBytes(32).toString('hex')
        if (!readyToRun(job) || !claimJob(job, client, {
          attempt: attemptOf(job) + 1,
        })) {
          endRules(job, 'inbox', 'blocked')
          save()
          return send(res, 200, { claimed: false, reason: job.lifecycleBlocked ?? 'Переход отклонён.' })
        }
        const { startedAt, acceptedAt, attempts } = job
        Object.assign(job, { inboxClaim: claim, startedAt: at, acceptedAt: at, attempts: job.lifecycle.attempt })
        try { saveClaim(job) } catch (error) {
          delete job.inboxClaim
          if (setState(job, 'queued', { reason: 'claim-save-error' }))
            Object.assign(job, { startedAt, acceptedAt, attempts })
          throw error
        }
        return send(res, 200, { claimed: true, claim, task: (delivery.prefix ?? delivery.input)(job.task) })
      }
      if (refreshChatGPT(job, at)) save()
      if (typeof body?.claim !== 'string' || body.claim !== job.inboxClaim) return unavailable()
      const { outcome, report, proposals } = body
      if (!['done', 'failed'].includes(outcome) || typeof report !== 'string' || !report.trim()
          || [...report].length > 40000 || (proposals !== undefined && !validProposals(proposals))) return invalid()
      const receipt = createHash('sha256').update(JSON.stringify([outcome, report, proposals?.map(p =>
        Object.fromEntries(Object.entries(p).sort(([a], [b]) => a.localeCompare(b))))])).digest('hex')
      const observation = { started: Number.isFinite(Date.parse(job.startedAt)) ? Date.parse(job.startedAt) : null }
      const result = { ok: outcome === 'done' }
      if (job.inboxReceipt === receipt && ['done', 'failed'].includes(job.status)) {
        save()
        endRules(job, 'inbox', outcome)
        return send(res, 200, { accepted: true })
      }
      if (job.status !== 'running' || Date.parse(job.lease?.expiresAt) <= Date.parse(at))
        return send(res, 409, { error: 'Задача уже закончена или срок аренды истёк.' })
      const dir = join(DATA, 'jobs', id)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeAnswer(dir, report)
      if (job.lifecycle?.state === 'CLAIMED' &&
          !setState(job, 'running', { at, actor: client, reason: 'result-received' }))
        return send(res, job.lifecycleBlocked ? 503 : 409, { error: job.lifecycleBlocked ?? 'Переход отклонён.' })
      if (!setState(job, outcome, { at, actor: client, intermediate: report }))
        return send(res, job.lifecycleBlocked ? 503 : 409, { error: job.lifecycleBlocked ?? 'Переход отклонён.' })
      Object.assign(job, { inboxReceipt: receipt, finishedAt: at,
        note: outcome === 'failed' ? 'ChatGPT сообщил об ошибке.' : null })
      if (proposals !== undefined) job.proposals = proposals
      Object.assign(job.items[0], { status: outcome, text: report, summary: summaryOf(report), error: job.note })
      recordResult(job, 'chatgpt', 'inbox', result, observation)
      save()
      endRules(job, 'inbox', outcome)
      return send(res, 200, { accepted: true })
    }

    if (req.method === 'GET' && (path === '/' || path === '/index.html'))
      return can('view') ? send(res, 200, readFileSync(join(HERE, 'ui.html')), 'text/html; charset=utf-8') : deny()
    if (req.method === 'GET' && path === '/api/agents')
      return can('view') ? send(res, 200, { agents: await Promise.all(AGENTS.map(a => agentView(a, job => canReadJobProject(job, client, keyed)))), rules: rules.status() }) : deny()
    const registryRoute = /^\/api\/registry(?:\/([^/]+))?$/.exec(path)
    if (req.method === 'GET' && registryRoute) {
      if (!can('view')) return deny()
      const id = registryRoute[1]
      if (!id) return send(res, 200, { helpers: await Promise.all(AGENTS.map(registryView)) })
      const agent = byId(id)
      return agent ? send(res, 200, await registryView(agent)) : send(res, 404, { error: 'Нет такого помощника.' })
    }
    if (req.method === 'GET' && path === '/api/route') {
      if (!can('view')) return deny()
      const kind = url.searchParams.get('kind') ?? 'code'
      if (!kindOrder(kind)) return send(res, 404, { error: 'Нет такого вида задачи.' })
      const priority = url.searchParams.get('priority') ?? '1'
      if (!/^[012]$/.test(priority)) return send(res, 400, { error: 'Приоритет: 0, 1 или 2.' })
      const project = url.searchParams.get('project') ?? 'tech'
      if (!PROJECTS.includes(project)) return send(res, 400, { error: 'Некорректный проект.' })
      const plan = planCodeRoute(kind, {
        prefer: url.searchParams.get('prefer'),
        only: url.searchParams.get('only')?.split(','),
        readOnly: url.searchParams.get('readOnly') === '1',
        needTools: url.searchParams.get('needTools')?.split(','),
        priority: Number(priority),
        project,
      })
      return plan.error
        ? send(res, plan.code, { ...plan.routed, error: plan.error })
        : send(res, 200, { ...plan.routed, order: plan.order })
    }
    if (req.method === 'GET' && path === '/api/auth/failures') {
      if (!can('view') || (client !== 'claude' && client !== 'bridge')) return deny()
      return send(res, 200, { failures: registry.failures() })
    }
    if (path.startsWith('/api/workflows')) {
      if (client !== 'bridge' || !hasScope(caller, 'workflows')) return send(res, 403, { error: 'Нет доступа.' })
      if (req.method === 'GET' && path === '/api/workflows/connector-diagnostics') {
        return send(res, 200, byId('gpt')?.connectorDiagnostics() ?? { stage: 'no-adapter' })
      }
      if (req.method === 'GET' && path === '/api/workflows/voice-inventory') {
        const tools = AGENTS.flatMap(agent => (agent.discoveredTools?.() ?? [])
          .filter(tool => ['allowed', 'confirmation-required'].includes(tool.permission))
          .map(({ id, app, effect, permission, aliases }) => ({ id, agent: agent.id, app, effect, permission, aliases })))
        const byApp = Object.values(tools.reduce((groups, tool) => {
          const key = tool.app ?? tool.agent
          const group = groups[key] ??= { app: key, actions: [], read: 0 }
          if (tool.effect === 'read') group.read++
          else if (group.actions.length < 24) group.actions.push(tool)
          return groups
        }, Object.create(null))).slice(0, 30)
        const jobs = state.jobs.filter(j => visible(j) && j.workflow && (j.status === 'queued' || j.status === 'waiting-confirmation'))
          .slice(0, 5).map(j => {
            const { id, status, waitingForTool, step, tool, effect } = workflows.inspect(j.id)
            return { id, status, waitingForTool, step, tool, effect }
          })
        return send(res, 200, { byApp, jobs })
      }
      const route = /^\/api\/workflows\/(j-\d{8}-[0-9a-f]{6})\/route$/.exec(path)
      if (req.method === 'GET' && route) {
        const job = findVisibleJob(route[1]) && workflows.inspect(route[1])
        return job ? send(res, 200, job) : send(res, 404, { error: 'Нет такого поручения.' })
      }
      if (req.method === 'GET' && path === '/api/workflows/tools') {
        const query = (url.searchParams.get('q') ?? '').toLowerCase().slice(0, 100)
        const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset')) || 0)
        const agents = await workflowInventory()
        agents.unshift({ id: 'jarvis', status: 'ready', underCap: true, busy: false, queued: 0, tools: [composeTool] })
        const tools = agents.flatMap(({ id, status, underCap, busy, queued, tools }) => tools.map(
          ({ id: tool, description, schema, app, auth, effect, permission, aliases }) => ({
            agent: id, status, underCap, busy, queued, tool, description: description.slice(0, 350),
            app, auth, effect, permission, aliases,
            ...(query && JSON.stringify(schema ?? {}).length < 6000 ? { schema } : {}),
          }))).filter(t => !query || [t.tool, t.app, t.description].some(v => v?.toLowerCase().includes(query)))
        return send(res, 200, { tools: tools.slice(offset, offset + 15), next: offset + 15 < tools.length ? offset + 15 : null })
      }
      const preview = /^\/api\/workflows\/(j-\d{8}-[0-9a-f]{6})\/preview$/.exec(path)
      if (req.method === 'GET' && preview) {
        const message = findVisibleJob(preview[1]) && workflows.preview(preview[1])
        return message ? send(res, 200, message) : send(res, 404, { error: 'Нет письма, ожидающего подтверждения.' })
      }
      if (!mutating) return send(res, 404, { error: 'Нет такого пути.' })
      const parts = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        // a new letter may carry its files (base64, at most 10 MB of files); every other workflow request stays small
        if (size > (path === '/api/workflows' ? 15 * 1024 * 1024 : 65536)) return send(res, 413, { error: 'Слишком длинный запрос.' })
        parts.push(chunk)
      }
      if (!recheck('workflows')) return deny()
      try {
        const body = JSON.parse(Buffer.concat(parts).toString('utf8'))
        if (hasRuleFields(body)) return send(res, 400, { error: 'Поля обязательных правил запрещены.' })
        if (path === '/api/workflows/resume') {
          if (!can('agents:resume') || !recheck('agents:resume')) return deny()
          const job = findVisibleJob(body.id) && workflows.resume(body.id)
          return job ? send(res, 200, job) : send(res, 404, { error: 'Нет такого поручения.' })
        }
        if (path === '/api/workflows/voice-offer') {
          const offer = workflows.voiceOffer(body.renew === true, body.effect, typeof body.subject === 'string' ? body.subject : undefined)
          return send(res, offer.id ? 200 : 409, offer)
        }
        if (path === '/api/workflows/voice-decision') {
          const result = workflows.voiceDecision(body)
          if (result.id) setImmediate(workflows.tick)
          return send(res, result.id ? 200 : 409, result)
        }
        if (path === '/api/workflows/send-pending') {
          const heard = typeof body.id === 'string' && typeof body.token === 'string' ? { id: body.id, token: body.token } : null
          // A half binding (id without token or the reverse) is refused, never read as «no binding» (codex audit).
          if (!heard && (body.id !== undefined || body.token !== undefined)) return send(res, 409, { reason: 'changed' })
          const result = workflows.sendPending(typeof body.subject === 'string' ? body.subject : undefined, heard)
          if (result.id) setImmediate(workflows.tick)
          return send(res, result.id ? 200 : 409, result)
        }
        if (path !== '/api/workflows') return send(res, 404, { error: 'Нет такого пути.' })
        const count = state.jobs.length
        const job = workflows.create(body.task, body.steps, { sendNow: body.sendNow === true })
        const existing = state.jobs.length === count
        setImmediate(workflows.tick)
        return send(res, existing ? 200 : 201, { ...jobForCaller(job), existing })
      } catch (error) {
        return send(res, error.code === 'LIFECYCLE_UNAVAILABLE' ? 503 : 400, { error: error.message })
      }
    }
    if (req.method === 'GET' && path === '/api/overview') {
      if (!can('jobs:read')) return deny()
      const includeOrphans = client === 'claude' && keyed && caller.kind !== 'job' && !caller.job
      return send(res, 200, coordinatorOverview(state.jobs.filter(job => visible(job) && (client === 'chatgpt-gateway' || rules.canReadProject(job, client))), includeOrphans))
    }
    const historyPath = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})\/history$/.exec(path)
    if (req.method === 'GET' && historyPath) {
      if (!can('jobs:read')) return deny()
      const job = findVisibleJob(historyPath[1])
      if (!job) return send(res, 404, { error: 'Нет такой задачи.' })
      const transitions = lifecycle.history(job.id, COORDINATOR_LIMIT).map(entry => ({
        at: entry.at, seq: entry.seq, job: entry.job, project: entry.project, from: entry.from, to: entry.to,
        executor: entry.executor, attempt: entry.attempt, reason: coordinatorReason(entry.reason), actor: entry.actor,
        rules: { seq: entry.rules?.seq ?? null },
        intermediate: entry.intermediate ? { length: entry.intermediate.length, sha256: entry.intermediate.sha256 } : null,
        error: entry.error ? coordinatorError(entry).error : null,
      }))
      return send(res, 200, { transitions })
    }
    if (req.method === 'GET' && path === '/api/jobs') {
      if (!canReadJobs) return deny()
      const limit = Math.min(Number(url.searchParams.get('limit')) || 30, 100)
      // ?pending=announce: JARVIS's jobs that are over for good and not yet told (the bridge's notices)
      const seen = state.jobs.filter(visible)
      if (url.searchParams.get('pending') === 'announce' && !can('notices')) return deny()
      if (url.searchParams.get('pending') === 'announce') return send(res, 200, { jobs: state.jobs.filter((j) => visibleNotice(j) && j.notify && !j.announcedAt && (!busyJob(j) || j.workflowWait)).slice(0, limit).map(j => ({
        ...jobForCaller(j),
        ...(j.status === 'waiting-confirmation' && j.workflow?.confirmation
          ? { confirmation: { code: j.workflow.confirmation.code, effect: j.workflow.confirmation.effect,
            app: j.workflow.confirmation.app, ...(j.workflow.confirmation.mail ? {
              to: j.workflow.confirmation.args.to, subject: j.workflow.confirmation.args.subject,
            } : {}) } } : {}),
      })) })
      // ?active=1: what is waiting or under way now, oldest first, with the agent's state
      if (url.searchParams.get('active') === '1') return send(res, 200, { jobs: seen.filter(j => busyJob(j) || j.status === 'waiting-confirmation').map(jobForCaller) })
      return send(res, 200, { jobs: seen.slice(-limit).reverse().map(jobForCaller) })
    }
    const told = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})(-a[0-9]{6}|-w[0-7])?\/announced$/.exec(path)
    if (told && mutating) {
      if (!can('notices')) return deny()
      if (!await checkEmptyAction('notices')) return
      const j = state.jobs.find(job => job.id === told[1] && visibleNotice(job))
      if (!j) return send(res, 404, { error: 'Нет такой задачи.' })
      const suffix = j.status === 'waiting-confirmation' ? `-a${j.workflow.confirmation.code}` : j.workflowWait ? `-w${j.workflow.next}` : undefined
      if (told[2] !== suffix) return send(res, 409, { error: 'Уведомление уже изменилось.' })
      if (j.announcedAt) return send(res, 409, { error: 'Уже сообщено.', announcedAt: j.announcedAt })
      if (busyJob(j) && !j.workflowWait) return send(res, 409, { error: 'Задача ещё не закончена.' })
      j.announcedAt = now()
      save()
      log(`job ${j.id}: told to the owner`)
      return send(res, 200, { ok: true, announcedAt: j.announcedAt })
    }
    let m = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})$/.exec(path)
    if (m && req.method === 'GET') {
      if (!canReadJobs) return deny()
      const j = findVisibleJob(m[1])
      return j ? send(res, 200, { ...jobForCaller(j), ...(client === 'bridge' && j.status === 'done' && j.proposals !== undefined ? { proposals: j.proposals } : {}) }) : send(res, 404, { error: 'Нет такой задачи.' })
    }
    m = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})\/wait$/.exec(path)
    if (m && req.method === 'GET') {
      if (!canReadJobs) return deny()
      const id = m[1]
      const secs = Math.min(Math.max(Number(url.searchParams.get('seconds')) || 20, 1), 30)
      const end = Date.now() + secs * 1000
      let j = findVisibleJob(id)
      // a queue job is over when its pictures are made AND the queue has answered for each of them
      const busy = busyJob
      while (j && busy(j) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 1000))
        j = findVisibleJob(id)
      }
      return j ? send(res, 200, { ...jobForCaller(j), timedOut: busy(j) }) : send(res, 404, { error: 'Нет такой задачи.' })
    }
    // -- the brand style reference: what the hub holds; only the courier sets or removes it (a copy of the panel's)
    if (req.method === 'GET' && path === '/api/reference') {
      if (!can('view') && !can('reference:write')) return deny()
      const m = refMeta()
      return send(res, 200, { reference: m ? { sha256: m.sha256, type: m.type, bytes: m.bytes, at: m.at } : null })
    }
    if ((req.method === 'POST' || req.method === 'DELETE') && path === '/api/reference' && (client !== 'courier' || !hasScope(caller, 'reference:write'))) return send(res, 403, { error: 'Референс задаётся только в панели Юг-Трансфера.' })
    if (req.method === 'DELETE' && path === '/api/reference') {
      if (!await checkEmptyAction('reference:write')) return
      rmSync(REF_META, { force: true })
      if (existsSync(REF_DIR)) for (const f of readdirSync(REF_DIR)) if (/^current\./.test(f)) rmSync(join(REF_DIR, f), { force: true })
      log('reference removed')
      return send(res, 200, { ok: true })
    }
    if (req.method === 'POST' && path === '/api/reference') {
      const type = String(req.headers['content-type'] ?? '').split(';')[0].trim()
      const want = String(req.headers['x-reference-sha256'] ?? '')
      if (!REF_TYPES[type] || !/^[0-9a-f]{64}$/.test(want)) return send(res, 400, { error: 'Нужна фотография JPG, PNG или WebP и её sha256.' })
      const parts = []
      let size = 0
      for await (const c of req) {
        size += c.length
        if (size > REF_MAX) return send(res, 413, { error: 'Референс больше 10 МБ.' })
        parts.push(c)
      }
      if (!recheck('reference:write')) return deny()
      const buf = Buffer.concat(parts)
      if (createHash('sha256').update(buf).digest('hex') !== want) return send(res, 400, { error: 'Файл пришёл не целиком.' })
      mkdirSync(REF_DIR, { recursive: true, mode: 0o700 })
      const ext = REF_TYPES[type]
      const tmp = join(REF_DIR, `.${process.pid}.part`)
      writeFileSync(tmp, buf, { mode: 0o600 })
      renameSync(tmp, join(REF_DIR, `current.${ext}`))
      for (const f of readdirSync(REF_DIR)) if (/^current\./.test(f) && f !== `current.${ext}`) rmSync(join(REF_DIR, f), { force: true })
      writeFileSync(`${REF_META}.tmp`, JSON.stringify({ sha256: want, type, bytes: buf.length, at: now() }), { mode: 0o600 })
      renameSync(`${REF_META}.tmp`, REF_META)
      log(`reference set: ${type}, ${buf.length} bytes, ${want.slice(0, 12)}`)
      return send(res, 200, { ok: true })
    }
    // -- the courier: what is to be taken to the queue, and what the queue answered
    if (req.method === 'GET' && path === '/api/deliveries') {
      if (!can('deliveries')) return deny()
      const items = []
      for (const j of state.jobs) {
        if (!visible(j) || !j.target || j.status === 'cancelled') continue
        for (const i of j.items) {
          if (!awaitingQueue(j, i)) continue
          if (i.queue?.state === 'retry' && Date.parse(i.queue.nextAt ?? 0) > Date.now()) continue
          items.push({ jobId: j.id, n: i.n, target: j.target, caption: j.caption ?? '', attempts: i.queue?.attempts ?? 0, file: `/jobs/${j.id}/${i.n}.jpg` })
        }
      }
      return send(res, 200, { items })
    }
    m = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})\/items\/(\d{1,2})\/queue$/.exec(path)
    if (m && mutating) {
      if (client !== 'courier' || !can('deliveries')) return deny()
      const j = findVisibleJob(m[1])
      const it = j?.items.find((x) => x.n === Number(m[2]))
      if (!j?.target || j.status === 'cancelled' || !it?.jpg || it.status !== 'done') return send(res, 404, { error: 'Нет такой картинки для очереди.' })
      if (QUEUE_FINAL.has(it.queue?.state)) return send(res, 409, { error: 'Ответ очереди по этой картинке уже записан.', queue: it.queue })
      const parts = []
      let size = 0
      for await (const c of req) {
        size += c.length
        if (size > 4096) return send(res, 413, { error: 'Слишком длинный запрос.' })
        parts.push(c)
      }
      if (!recheck('deliveries')) return deny()
      if (QUEUE_FINAL.has(it.queue?.state)) return send(res, 409, { error: 'Ответ очереди по этой картинке уже записан.', queue: it.queue })
      if (!awaitingQueue(j, it)) return send(res, 404, { error: 'Нет такой картинки для очереди.' })
      let b
      try {
        b = JSON.parse(Buffer.concat(parts).toString('utf8'))
      } catch {
        return send(res, 400, { error: 'Нужен JSON.' })
      }
      // The courier's state belongs to this item's delivery queue.
      const { state: queueState, ...fields } = b ?? {}
      if (hasRuleFields(fields) || hasRuleFields(queueState)) return send(res, 400, { error: 'Поля обязательных правил запрещены.' })
      if (!QUEUE_STATES.has(b?.state)) return send(res, 400, { error: 'Состояние: added, duplicate, failed, skipped или retry.' })
      const attempts = (it.queue?.attempts ?? 0) + 1
      it.queue = {
        state: b.state,
        attempts,
        at: now(),
        ...(typeof b.queueId === 'string' && /^[0-9a-f]{32}$/.test(b.queueId) ? { queueId: b.queueId } : {}),
        ...(typeof b.error === 'string' && b.error ? { error: b.error.slice(0, 300) } : {}),
        ...(b.state === 'retry' ? { nextAt: new Date(Date.now() + Math.min(Math.max(Number(b.retryInMs) || 60_000, 10_000), 3_600_000)).toISOString() } : {}),
      }
      save()
      log(`job ${j.id} picture ${it.n}: queue ${it.queue.state}${it.queue.queueId ? ` ${it.queue.queueId}` : ''}`)
      return send(res, 200, { ok: true, queue: it.queue })
    }
    m = /^\/jobs\/(j-\d{8}-[0-9a-f]{6})\/(\d{1,2})\.jpg$/.exec(path)
    if (m && req.method === 'GET') {
      if (!can('view') && !can('deliveries')) return deny()
      const j = findVisibleJob(m[1])
      const it = j?.items.find((x) => x.n === Number(m[2]))
      const f = join(DATA, 'jobs', m[1], `${m[2]}.jpg`)
      if (!it?.jpg || (!can('view') && !awaitingQueue(j, it)) || !existsSync(f)) return send(res, 404, { error: 'Нет файла.' })
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': statSync(f).size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      return createReadStream(f).pipe(res)
    }
    if (path === '/api/candidates' || path.startsWith('/api/candidates/')) {
      if (!keyed) return deny()
      return await handleCandidateRequest(req, res, url, caller, can, recheck, deny)
    }
    if (path === '/api/plans' || path.startsWith('/api/plans/')) {
      if (!keyed || caller.job?.graph || caller.job?.plan || caller.job?.graphVerify) return deny()
      return await handlePlanRequest(req, res, path, client, can, recheck, deny)
    }
    if (path === '/api/graphs' || path.startsWith('/api/graphs/')) {
      if (!keyed || caller.job?.graph || caller.job?.plan || caller.job?.graphVerify) return deny()
      return await handleGraphRequest(req, res, path, client, can, recheck, checkEmptyAction, deny)
    }
    const primaryGPT = path === '/api/jobs/gpt-primary'
    if (req.method === 'POST' && (path === '/api/jobs' || primaryGPT)) {
      if (primaryGPT && (!keyed || client !== 'bridge' || caller.kind !== 'internal' || !can('jobs:create'))) return deny()
      const gateway = client === 'chatgpt-gateway'
      if (gateway ? !can('jobs:research') : !can('jobs:create') && !can('jobs:code')) return deny()
      const parts = []
      let size = 0
      for await (const c of req) {
        size += c.length
        if (size > 32768) return send(res, 413, { error: 'Слишком длинный запрос.' })
        parts.push(c)
      }
      let body
      let graphFields = false
      let planFields = false
      try {
        body = JSON.parse(Buffer.concat(parts).toString('utf8'), (key, value) => {
          if (key === 'graph' || key === 'parentGraph' || key === 'graphVerify') graphFields = true
          if (key === 'plan' || key === 'parentPlan') planFields = true
          return value
        })
      } catch {
        return send(res, 400, { error: 'Нужен JSON.' })
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'Нужен JSON.' })
      if (hasRuleFields(body)) return gateway ? deny() : send(res, 400, { error: 'Поля обязательных правил запрещены.' })
      if (graphFields) return gateway ? deny() : send(res, 400, { error: 'Поля связи с графом запрещены.' })
      if (planFields) return gateway ? deny() : send(res, 400, { error: 'Поля связи с планом запрещены.' })
      if (primaryGPT && (body.type !== 'text' || body.agent !== 'gpt' || !body.project || body.notify !== true ||
          typeof body.requestKey !== 'string' || !/^primary\.[a-f0-9]{64}$/.test(body.requestKey) ||
          Object.keys(body).some(k => !['type', 'agent', 'project', 'task', 'notify', 'requestKey', 'memoryRefs', 'memoryPack'].includes(k)) ||
          rules.status().mode !== 'required' || rules.status().reason)) return deny()
      // Bind retries to the original operation, including project and private inputs.
      // Keep only a digest in the snapshot. Pre-upgrade jobs have no digest.
      let digest
      const requestDigest = () => digest ??= createHash('sha256').update(path).update(JSON.stringify(body, (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
          : value)).digest('hex')
      const replay = job => job.requestDigest && job.requestDigest !== requestDigest()
        ? send(res, 409, { error: 'Ключ запроса уже использован с другими параметрами.' })
        : send(res, 200, jobForCaller(job))
      const requestFields = () => {
        if (body.requestKey !== undefined && (typeof body.requestKey !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(body.requestKey))) return null
        if (body.project !== undefined && !['tech', 'helpers', 'jarvis', 'yug-transfer'].includes(body.project)) return null
        if (body.priority !== undefined && (!Number.isInteger(body.priority) || body.priority < 0 || body.priority > 2)) return null
        if (body.deadlineAt !== undefined && (typeof body.deadlineAt !== 'string' || !Number.isFinite(Date.parse(body.deadlineAt)))) return null
        return {
          ...(primaryGPT ? { gptOnly: true } : {}),
          ...(body.project !== undefined ? { project: body.project } : {}),
          ...(body.priority !== undefined ? { priority: body.priority } : {}),
          ...(body.deadlineAt !== undefined ? { deadlineAt: new Date(body.deadlineAt).toISOString() } : {}),
          ...(body.requestKey !== undefined ? { requestKey: body.requestKey, requestClient: client, requestDigest: requestDigest() } : {}),
        }
      }
      const blockedMemory = () => {
        if (!['code', 'text'].includes(body.type) ||
            (!body.memoryRefs?.length && !body.memoryPack?.length &&
             !body.backupMemoryRefs?.length && !body.backupMemoryPack?.length)) return false
        if (client !== 'bridge' && body.type !== 'code') return false
        if (body.project !== undefined || client !== 'bridge') {
          const project = body.project ?? 'tech'
          if (rules.canReadProject({ project, rulesProject: project }, client)) return false
          deny()
          return true
        }
        // References such as knowledge#12 and free-text packs carry no resolvable project metadata here.
        // The authenticated bridge must scope both the primary and backup memory to body.project.
        send(res, 422, { error: 'Уточните проект', ...resolveProject({ askWhenUnknown: true }) })
        return true
      }
      const invalidFields = () => send(res, 400, { error: 'Некорректные поля задачи: project, priority, deadlineAt или requestKey.' })
      if (gateway) {
        if (body.type !== 'text' || !['standard', 'deep'].includes(body.research) || !publicForDot(body.task)
            || Object.keys(body).some(key => !['type', 'research', 'task', 'requestKey'].includes(key))) return deny()
        if (!recheck('jobs:research')) return deny()
        const queue = requestFields()
        if (!queue) return invalidFields()
        const existing = () => findRequestJob(state.jobs, client, body.requestKey)
        const atCap = () => state.jobs.filter(j => j.by === client && j.createdAt.slice(0, 10) === now().slice(0, 10)).length >= 20
        const capped = () => send(res, 429, { error: 'Дневной предел 20 задач исчерпан.' })
        let job = existing()
        if (job) return replay(job)
        if (atCap()) return capped()
        const inventory = await workflowInventory('research.public')
        const route = selectTool(inventory.filter(view => view.id === 'dot'), { tool: 'research.public', effect: 'read' })[0]
        if (!recheck('jobs:research')) return deny()
        job = existing()
        if (job) return replay(job)
        if (atCap()) return capped()
        if (!route) return send(res, 503, { error: 'Сейчас нет доступного исполнителя исследования.' })
        const selected = byId(route.agent.id)
        const r = createTextJob(selected, { task: body.task, by: client, research: selected.callbackJobs === true, queue })
        return r.error ? send(res, r.code, { error: r.error }) : send(res, 201, jobForCaller(r.job))
      }
      const directCode = (client === 'claude' || client === 'bridge') && can('jobs:code')
        && !req.headers['x-forwarded-for'] && !req.headers.origin
        && (client !== 'bridge' || !('x-forwarded-for' in req.headers || 'origin' in req.headers))
      const repeat = () => {
        const job = findRequestJob(state.jobs, client, body.requestKey)
        if (!job) return false
        if (!canReadJobProject(job, client, keyed)) {
          send(res, 404, { error: 'Нет такой задачи.' })
          return true
        }
        if (job.type === 'code' ? directCode && recheck('jobs:code') : can('jobs:create') && recheck('jobs:create'))
          replay(job)
        else deny()
        return true
      }
      if (body.agent === 'chatgpt') {
        if (!['bridge', 'claude'].includes(client) || !can('jobs:create') || !recheck('jobs:create')) return deny()
        if (body.type !== 'text' || body.research !== undefined) return send(res, 400, { error: 'Нужна текстовая задача.' })
        const queue = requestFields()
        if (!queue) return invalidFields()
        if (repeat()) return
        if (!rules.canReadProject(queue, 'chatgpt')) return deny()
        if (blockedMemory()) return
        const r = createTextJob(byId('chatgpt'), { task: body.task, by: client === 'bridge' ? 'jarvis' : client, notify: body.notify, queue })
        return r.error ? send(res, r.code, { error: r.error }) : send(res, 201, jobForCaller(r.job))
      }
      // Code tasks come straight to the socket from Claude or the authenticated bridge.
      if (body?.type === 'code') {
        if (!directCode || !recheck('jobs:code')) return deny()
        if (client === 'bridge' && Object.hasOwn(body, 'allowLocalFallback'))
          return send(res, 403, { error: 'allowLocalFallback доступен только Claude с индивидуальным ключом и graphs:control.' })
        const queue = requestFields()
        if (!queue) return invalidFields()
        if (blockedMemory() || repeat()) return
        if (body.allowLocalFallback === true && client === 'claude' && keyed && can('graphs:control') && recheck('graphs:control')) queue.allowLocalFallback = true
        let r
        if (client === 'bridge') {
          const { project, priority, deadlineAt, requestKey, memoryRefs, memoryPack, memoryAudience, critical, allowLocalFallback, ...reviewBody } = body
          const review = validateBridgeCodeBody(reviewBody)
          if (!review.ok) return send(res, review.code, { error: review.error })
          let inbox
          try {
            inbox = buildReviewInbox({ root: REVIEW_ROOT, teamIn: TEAM_IN, task: review.task })
          } catch (error) {
            if (error instanceof ReviewSnapshotError) return send(res, 422, { error: error.message })
            console.error('[hub] review snapshot failed:', error.message)
            return send(res, 500, { error: 'Не удалось подготовить снимок проекта JARVIS.' })
          }
          try {
            r = createCodeJob({ type: 'code', kind: review.kind, readOnly: true, inbox, memoryRefs, memoryPack, memoryAudience, critical }, 'jarvis', queue)
          } finally {
            rmSync(join(TEAM_IN, inbox), { recursive: true, force: true })
          }
        } else {
          r = createCodeJob(body, 'claude', queue)
        }
        return r.error
          ? send(res, r.code, { ...r.routed, error: r.error, ...(r.helpers ? { helpers: r.helpers } : {}) })
          : send(res, 201, { ...jobForCaller(r.job), helpers: r.helpers })
      }
      if (!can('jobs:create') || !recheck('jobs:create')) return deny()
      const queue = requestFields()
      if (!queue) return invalidFields()
      if (blockedMemory() || repeat()) return
      const fromJarvis = client === 'bridge'
      const memory = fromJarvis ? {
        memoryRefs: body.memoryRefs, memoryPack: body.memoryPack,
        backupMemoryRefs: body.backupMemoryRefs, backupMemoryPack: body.backupMemoryPack,
      } : {}
      const namedAgent = body?.agent ? byId(body.agent) : null
      if (namedAgent?.delegation?.includes('research')) return send(res, 403, { error: 'Исполнитель выбирается автоматически.' })
      if (body?.research !== undefined) {
        if (!fromJarvis || body.type !== 'text' || body.agent !== undefined
            || !['standard', 'deep', 'monitoring'].includes(body.research))
          return send(res, 400, { error: 'Некорректное исследовательское задание.' })
        const route = selectTool(await workflowInventory('research.public'), { tool: 'research.public', effect: 'read' })[0]
        if (!recheck('jobs:create')) return deny()
        if (blockedMemory() || repeat()) return
        if (!route) return send(res, 503, { error: 'Сейчас нет доступного исполнителя исследования.' })
        const selected = byId(route.agent.id)
        const r = createTextJob(selected, { task: body.task, by: 'jarvis', notify: body.notify === true, research: selected.callbackJobs === true, ...memory, memoryAudience: 'dot', queue })
        return r.error ? send(res, r.code, { error: r.error }) : send(res, 201, jobForCaller(r.job))
      }
      const target = namedAgent ?? (!body.agent ? byId('codex') : null)
      let initialBackup = null
      let initialFailure = null
      if ((fromJarvis && target?.delegation?.length) || (body.type === 'text' && target?.id === 'gpt')) {
        const view = await agentView(target)
        const unavailable = !view.routable && ['down', 'unknown', 'unauthorized'].includes(view.status) && !view.hold
        const project = queue.project ?? 'tech'
        const candidate = { type: 'text', agent: target.id, task: body.task, project, rulesProject: project }
        if (body.type === 'text' && (unavailable || view.hold || !view.underCap)) {
          if (primaryGPT) return send(res, 503, { error: 'GPT недоступен.' })
          initialFailure = view.hold?.kind ?? (!view.underCap ? 'limit' : view.status)
          initialBackup = await availableTextBackup(candidate)
        }
        if (!recheck('jobs:create')) return deny()
        if (blockedMemory() || repeat()) return
        if (fromJarvis && unavailable && !initialBackup && !(initialFailure && dotBackupDenied(candidate)))
          return send(res, 503, { error: 'Выбранный исполнитель сейчас недоступен.' })
      }
      const r = createJob({ agent: body.agent, type: body.type ?? 'images', theme: body.theme, count: body.count ?? 1, target: body.target ?? null, scenes: body.scenes ?? null, caption: body.caption ?? null, task: body.task ?? null, notify: fromJarvis && body.notify === true, by: fromJarvis ? 'jarvis' : client === 'ui' ? 'owner-ui' : client, ...memory, queue, initialBackup, initialFailure })
      return r.error ? send(res, r.code, { error: r.error }) : send(res, 201, jobForCaller(r.job))
    }
    m = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})\/cancel$/.exec(path)
    if (m && mutating) {
      if (!can('jobs:cancel')) return deny()
      if (!await checkEmptyAction('jobs:cancel')) return
      const j = findVisibleJob(m[1])
      const review = j?.lifecycle?.state === 'REVIEW'
      if (!j || (!review && (j.plan || j.graphVerify)) || (j.graph && !can('graphs:control')) || (client !== 'ui' && client !== 'bridge' && j.by !== client)) return send(res, 404, { error: 'Нет такой задачи.' })
      if ((j.graph || review) && (!can('graphs:control') || !recheck('graphs:control'))) return deny()
      const refreshed = j.agent === 'chatgpt' ? refreshChatGPT(j, now(), false) : refreshInboxJob(j, now(), setState)
      if (refreshed) save()
      if (j.workflow && !review) return workflows.cancel(j.id) ? send(res, 200, jobForCaller(j))
        : send(res, 409, { error: 'Поручение завершено или отправка уже началась.' })
      const actor = !review && (client === 'ui' || client === 'bridge') ? 'owner' : client
      const result = cancelQueuedJob(j, actor, 'cancelled', review)
      if (result) return send(res, result.code, { error: result.error })
      return send(res, 200, jobForCaller(j))
    }
    m = /^\/api\/agents\/([a-z0-9-]+)\/clear$/.exec(path)
    if (m && mutating) {
      if (!can('agents:resume')) return deny()
      if (!await checkEmptyAction('agents:resume')) return
      if (!byId(m[1])) return send(res, 404, { error: 'Нет такого агента.' })
      delete state.agents[m[1]]
      save()
      log(`hold of ${m[1]} cleared by the owner`)
      setImmediate(pump)
      return send(res, 200, { ok: true })
    }
    send(res, 404, { error: 'Нет такого пути.' })
  } catch (e) {
    console.error('[hub] request failed:', e?.message)
    send(res, 500, { error: 'Внутренняя ошибка.' })
  }
})

rmSync(SOCKET, { force: true })
server.listen(SOCKET, () => {
  chmodSync(SOCKET, 0o660)
  try {
    if (process.env.HUB_SOCKET_GROUP) chownSync(SOCKET, process.getuid(), Number(process.env.HUB_SOCKET_GROUP))
  } catch (e) {
    console.error('[hub] socket group:', e.message)
  }
  log(`listening on ${SOCKET}; agents: ${AGENTS.map((a) => a.id).join(', ')}`)
  setImmediate(pump)
  // a helper whose limit rest is over takes its waiting tasks again without anyone asking
  setInterval(pump, 60_000).unref()
  setInterval(workflows.tick, 2000).unref()
  setImmediate(workflows.tick)
  setInterval(tickGraphs, 2000).unref()
  setImmediate(tickGraphs)
})
const stop = () => {
  if (shuttingDown) return
  shuttingDown = true
  setTimeout(() => process.exit(0), 3000)
  for (const job of state.jobs) {
    const current = job.lifecycle ?? fromLegacy(job)
    if (job.status !== 'running' && !['CLAIMED', 'RUNNING'].includes(current.state)) continue
    try { lifecycle.recordShutdown(job, current.state) } catch (error) {
      log('Shutdown journal write failed', job.id, error.code ?? error.message)
    }
  }
  for (const r of running.values()) {
    r.finishImage?.({ kind: 'cancelled' })
    delete r.finishImage
    try { r.child?.kill('SIGTERM') } catch (error) {
      log('Shutdown child kill failed', r.jobId, error.code ?? error.message)
    }
  }
  const boundedFlush = outcomeStats && Promise.race([
    new Promise(resolve => setTimeout(resolve, 250)),
    outcomeStats.flush().catch(() => log('registry statistics snapshot could not be saved')),
  ])
  server.close(async () => {
    await boundedFlush
    process.exit(0)
  })
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
