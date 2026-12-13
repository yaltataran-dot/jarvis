import { WRITE_KINDS } from './router.mjs'
import { fromLegacy, MAX_ATTEMPTS, setState, unknownOutcome } from './jobLifecycle.mjs'

const projects = new Set(['tech', 'helpers', 'jarvis', 'yug-transfer'])
const hour = 60 * 60_000
export const deadlineNote = 'Срок ожидания исполнителя истёк'

const waitHours = job => job.type === 'text' && job.agent !== 'chatgpt' ? 6 : 24

export function queueFields(job) {
  const created = Date.parse(job.createdAt)
  return {
    project: projects.has(job.project) ? job.project : 'tech',
    priority: Number.isInteger(job.priority) && job.priority >= 0 && job.priority <= 2 ? job.priority : 1,
    deadlineAt: job.deadlineAt ?? (Number.isFinite(created) ? new Date(created + waitHours(job) * hour).toISOString() : null),
    attempts: job.attempts ?? (job.type === 'code' ? job.tried?.length ?? 0 : job.startedAt ? 1 : 0),
  }
}

export function phaseOf(job) {
  switch (job.status) {
    case 'created':
    case 'queued':
    case 'waiting-confirmation':
    case 'done':
    case 'cancelled':
      return job.status
    case 'running':
      return !job.acceptedAt ? 'queued' : ['dot', 'chatgpt'].includes(job.agent) ? 'accepted' : 'running'
    default:
      return 'error'
  }
}

export function nextQueued(jobs, eligible) {
  let next = null
  for (const job of jobs) {
    if (eligible(job) && (!next || job.priority > next.priority)) next = job
  }
  return next
}

export function startDeadline(job) {
  const handoff = Date.parse(job.handoffAt ?? job.route?.handoffs?.at(-1)?.at)
  if (job.type === 'code' && phaseOf(job) === 'queued' && Number.isFinite(handoff)) return handoff + waitHours(job) * hour
  const deadline = Date.parse(job.deadlineAt)
  return job.acceptedAt || job.tried?.some(attempt => attempt.acceptedAt) || !Number.isFinite(deadline) ? Infinity : deadline
}

export function expireJob(job, at, changeState = setState) {
  if (!(startDeadline(job) <= Date.parse(at))) return false
  if (!changeState(job, 'failed', { state: 'TIMEOUT', at, reason: 'deadline' })) return false
  const note = job.handoffAt || job.route?.handoffs?.length ? `${deadlineNote} после передачи задачи` : deadlineNote
  Object.assign(job, { finishedAt: at, note })
  for (const item of job.items) {
    if (['queued', 'running'].includes(item.status)) Object.assign(item, { status: 'failed', error: note })
  }
  return true
}

export function refreshInboxJob(job, at, changeState = setState) {
  if (job.agent !== 'chatgpt') return false
  // the one-hour inbox rule stays authoritative: the lease can only shorten it (an edited/old acceptedAt still expires)
  const byAccept = Date.parse(job.acceptedAt) + hour
  const expiresAt = job.lease ? Math.min(Date.parse(job.lease.expiresAt), Number.isFinite(byAccept) ? byAccept : Infinity) : byAccept
  const released = job.status === 'running' && expiresAt <= Date.parse(at)
  if (released) {
    if (job.lifecycle) return recoverLease(job, at, changeState)
    if (!changeState(job, 'queued', { state: 'RETRY', at, reason: 'lease-expired', actor: 'recovery' })) return false
    Object.assign(job, { acceptedAt: null, startedAt: null })
    job.items[0].status = 'queued'
    delete job.inboxClaim
  }
  return (job.status === 'queued' && expireJob(job, at, changeState)) || released
}

export function findRequestJob(jobs, client, key) {
  return key === undefined ? undefined : jobs.find(job => job.requestClient === client && job.requestKey === key)
}

export const canRetryTextFailure = kind => ['limit', 'unauthorized', 'down', 'transport', 'timeout', 'busy'].includes(kind)

// Treat domain- and path-like text as private when its scope cannot be established here.
const privateTaskPatterns = [
  /почт|письм|писем|входящ|вложени|календар|диск|документ|таблиц|метрик|посещени|посещаемост|телефон|госномер|статистик\p{L}*\s+(?:по\s+)?(?:веб[- ]?)?сайт|(?<!\p{L})(?:мой|моя|моё|мое|мои|моих|мою|моего|моей|моим|наш\p{L}*)(?!\p{L})/iu,
  /\b(?:gmail|outlook|email|e-mail|phone|license plate|mail|mailbox|inbox|attachment|calendar|drive|docs|documents?|sheets?|spreadsheet|metrika|analytics|site[_ ]statistics|my|our)\b/i,
  /@|\d(?:[\s()+.\/-]*\d){6}|\d{2}\s?\d{2}\s*no\s*\d{6}|(?<![\p{L}\p{N}])[а-яёa-z]{1,2}\s*\d{3}\s*[а-яёa-z]{2,3}(?:\s*\d{2,3})?(?![\p{L}\p{N}])/iu,
  /паспорт|снилс|инн(?!\p{L})|финанс|банк|плат[её]ж|баланс|зарплат|выручк|реквизит|сч[её]т|бюджет|доход|расход|прибыл|₽|€|\$|\b(?:passport|bank|iban|swift|credit card|account number|payment|salary|balance|revenue|budget|invoice|usd|eur|rub)\b/iu,
  /(?:^|[^\p{L}\p{N}])(?:~?\/|\.{1,2}\/|[a-z]:[\\/]|\\\\)\S|[\p{L}\p{N}_-]+[\\/][\p{L}\p{N}_.-]+|[\p{L}\p{N}_-]+\.[\p{L}\p{N}_-]{2,}|\b(?:localhost|intranet)\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[\da-f]{0,4}:[\da-f]*:[\da-f:]*\b/iu,
  /парол|секрет|токен|приватн\p{L}*\s+ключ|закрыт\p{L}*\s+ключ|\b(?:password|passwd|secret|token|bearer|credentials?|private[_ -]key|api[_ -]?key)\b|\b[a-z0-9_=-]{24,}\b/i,
]

export function publicForDot(task) {
  if (typeof task !== 'string') return false
  const text = task.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\p{Cc}/gu, ' ')
  return text.trim().length >= 3 && !privateTaskPatterns.some(pattern => pattern.test(text))
}

// Standalone text adapters are read-only. Workflow children must come from a read step.
const readOnlyText = job => job.type === 'text' && !job.workflow && (!job.parent || job.readOnlyResearch === true)

function textBackupCandidate(job) {
  if (job.gptOnly || job.graph || job.plan || job.graphVerify || !readOnlyText(job) || job.tried?.length > 1) return null
  return job.agent === 'dot' ? 'gpt' : job.agent === 'gpt' ? 'dot' : null
}

export const dotAccessNote = 'Резервный исполнитель не имеет доступа.'
export const dotBackupDenied = job => textBackupCandidate(job) === 'dot' && !publicForDot(job.task)

export function textBackup(job) {
  return dotBackupDenied(job) ? null : textBackupCandidate(job)
}

export function tryTextAgent(job, at) {
  const tried = job.tried ??= []
  if (tried.at(-1)?.agent !== job.agent) tried.push({ agent: job.agent, at })
}

export function recordTextFailure(job, at, kind, reason) {
  tryTextAgent(job, at)
  Object.assign(job.tried.at(-1), { kind, error: String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) })
}

export function useDotBackupMemory(job) {
  delete job.memoryPack
  delete job.memoryRefs
  if (job.backupMemoryPack) job.memoryPack = job.backupMemoryPack
  if (job.backupMemoryRefs?.length) job.memoryRefs = job.backupMemoryRefs
  job.memoryAudience = 'dot'
}

export function handOffText(job, agent, at, kind, reason, changeState = setState) {
  if (textBackup(job) !== agent.id) return false
  const { state } = job.lifecycle ?? fromLegacy(job)
  if (state !== 'QUEUED' && state !== 'RETRY' && !changeState(job, 'queued', {
    state: state === 'PAUSED' ? 'QUEUED' : 'RETRY', at, executor: agent.id, reason: 'handoff',
  })) return false
  recordTextFailure(job, at, kind, reason)
  if (job.acceptedAt) job.tried.at(-1).acceptedAt = job.acceptedAt
  if (agent.id === 'dot') useDotBackupMemory(job)
  Object.assign(job, { agent: agent.id, acceptedAt: null, startedAt: null, finishedAt: null,
    note: `${reason} Задача передана: ${agent.title}.` })
  Object.assign(job.items[0], { status: 'queued', error: null })
  tryTextAgent(job, at)
  return true
}

export function resetRetry(job) {
  Object.assign(job, { acceptedAt: null, startedAt: null, finishedAt: null })
  delete job.inboxClaim
  delete job.dotClaim
  for (const item of job.items) {
    if (item.status === 'running') item.status = 'queued'
  }
  if (job.type === 'code') {
    job.tried = (job.tried ?? []).filter(attempt => attempt.agent !== job.agent || attempt.partialWrites ||
      job.route?.handoffs?.some(handoff => handoff.from === attempt.agent))
    job.agent = null
  }
}

export function queueRetry(job, at, changeState = setState) {
  if (!changeState(job, 'queued', { at, reason: job.lifecycle.reason, actor: 'recovery' })) return false
  resetRetry(job)
  return true
}

export function recoverLease(job, at, changeState = setState, restart = false) {
  const { state, attempt } = job.lifecycle ?? fromLegacy(job)
  if (job.status === 'cancelled' || !['CLAIMED', 'RUNNING'].includes(state)) return false
  const reason = restart ? 'restart' : 'lease-expired'
  const context = { at, reason, actor: 'recovery' }
  const possibleCodeWrite = job.type === 'code' && !job.readOnly && WRITE_KINDS.includes(job.kind ?? 'code') &&
    job.tried?.at(-1)?.agent === job.agent && Boolean(job.agent)
  if (!job.graphVerify && (possibleCodeWrite || unknownOutcome(job))) {
    if (state === 'CLAIMED' && !changeState(job, 'running', { ...context, reason: 'unknown-outcome' })) return false
    if (!changeState(job, 'interrupted', { ...context, state: 'REVIEW', reason: 'unknown-outcome' })) return false
    job.note = 'Сервис не подтвердил изменение. Автоматического повтора не будет.'
  } else if (job.graphVerify || (!restart && Date.parse(job.deadlineAt) <= Date.parse(at)) || (!job.workflow && attempt >= MAX_ATTEMPTS)) {
    const cancelled = restart && job.graphVerify
    if (!changeState(job, cancelled ? 'cancelled' : 'failed', { ...context, state: cancelled ? 'CANCELLED' : restart ? 'FAILED' : 'TIMEOUT' })) return false
    job.note = restart && job.graphVerify ? 'Исход проверки после перезапуска неизвестен.'
      : restart ? 'Достигнут предел попыток после перезапуска.' : 'Срок аренды исполнителя истёк.'
  } else {
    if (!changeState(job, 'queued', { ...context, state: 'RETRY' })) return false
    if (job.agent === 'dot') job.resumeDot = true
    queueRetry(job, at, changeState)
    return true
  }
  delete job.inboxClaim
  delete job.dotClaim
  job.finishedAt = at
  for (const item of job.items) {
    if (['queued', 'running'].includes(item.status)) {
      item.status = job.status
      item.error = job.note
    }
  }
  return true
}

export function recoverJob(job, at, readAnswer, summarize, findAgent = () => null, changeState = setState) {
  if (job.status !== 'running' || job.workflow || job.agent === 'chatgpt') return
  const answer = ['text', 'code'].includes(job.type) ? readAnswer() : null
  if (answer !== null) {
    if (job.lifecycle?.state === 'CLAIMED' &&
        !changeState(job, 'running', { at, reason: 'answer-recovered', actor: 'recovery' })) return
    if (!changeState(job, 'done', { at, reason: 'answer-recovered', actor: 'recovery', intermediate: answer })) return
    Object.assign(job, { finishedAt: at, doneBy: job.agent, note: null })
    Object.assign(job.items[0], { status: 'done', text: answer, ...(job.type === 'text' ? { summary: summarize(answer) } : {}) })
    return
  }
  if (!job.graphVerify && readOnlyText(job) && job.agent === 'dot' && !job.acceptedAt && !job.lifecycle) {
    if (!changeState(job, 'queued', { state: 'RETRY', at, reason: 'restart', actor: 'recovery' })) return
    if (job.lifecycle) {
      job.resumeDot = true
      return queueRetry(job, at, changeState)
    }
    Object.assign(job, { startedAt: null, finishedAt: null, resumeDot: true })
    job.items[0].status = 'queued'
    return
  }
  if (job.graphVerify || (job.lifecycle && (unknownOutcome(job) || job.lifecycle.attempt >= MAX_ATTEMPTS ||
      !job.acceptedAt || !textBackup(job)))) return recoverLease(job, at, changeState, true)
  const restartReason = 'Служба перезапустилась во время задачи.'
  const denied = job.acceptedAt && dotBackupDenied(job)
  if (job.acceptedAt && readOnlyText(job)) {
    const backupId = textBackup(job)
    const backup = backupId && findAgent(backupId)
    if (backup && handOffText(job, backup, at, 'interrupted', restartReason, (target, status, ctx) =>
      changeState(target, status, { ...ctx, actor: 'recovery' }))) {
      if (job.lifecycle) queueRetry(job, at, changeState)
      return
    }
    if (['gpt', 'dot'].includes(job.agent))
      recordTextFailure(job, at, denied ? 'access' : 'interrupted', denied ? dotAccessNote : restartReason)
  }
  if (job.lifecycle) return recoverLease(job, at, changeState, true)
  if (!changeState(job, 'interrupted', { at, reason: 'restart', actor: 'recovery' })) return
  job.finishedAt = at
  job.note = denied ? dotAccessNote : 'Служба перезапускалась во время задачи; автоматически не повторяется.'
  for (const item of job.items) if (item.status === 'running' || item.status === 'queued') item.status = 'interrupted'
}
