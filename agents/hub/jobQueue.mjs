const projects = new Set(['tech', 'helpers', 'jarvis', 'yug-transfer'])
const hour = 60 * 60_000
export const deadlineNote = 'Срок ожидания исполнителя истёк'

export function queueFields(job) {
  const created = Date.parse(job.createdAt)
  return {
    project: projects.has(job.project) ? job.project : 'tech',
    priority: Number.isInteger(job.priority) && job.priority >= 0 && job.priority <= 2 ? job.priority : 1,
    deadlineAt: job.deadlineAt ?? (Number.isFinite(created) ? new Date(created + (job.type === 'text' ? 6 : 24) * hour).toISOString() : null),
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
      return !job.acceptedAt ? 'queued' : job.agent === 'dot' ? 'accepted' : 'running'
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
  const deadline = Date.parse(job.deadlineAt)
  return job.acceptedAt || job.tried?.some(attempt => attempt.acceptedAt) || !Number.isFinite(deadline) ? Infinity : deadline
}

export function expireJob(job, at) {
  if (!(startDeadline(job) <= Date.parse(at))) return false
  Object.assign(job, { status: 'failed', finishedAt: at, note: deadlineNote })
  for (const item of job.items) {
    if (['queued', 'running'].includes(item.status)) Object.assign(item, { status: 'failed', error: deadlineNote })
  }
  return true
}

export function findRequestJob(jobs, client, key) {
  return key === undefined ? undefined : jobs.find(job => job.requestClient === client && job.requestKey === key)
}

export const canRetryTextFailure = kind => ['limit', 'unauthorized', 'down', 'transport', 'timeout', 'busy'].includes(kind)

export function textBackup(job) {
  if (job.type !== 'text' || job.workflow || (job.parent && !job.readOnlyResearch) || job.tried?.length > 1) return null
  return job.agent === 'dot' ? 'gpt' : job.agent === 'gpt' ? 'dot' : null
}

export function tryTextAgent(job, at) {
  const tried = job.tried ??= []
  if (tried.at(-1)?.agent !== job.agent) tried.push({ agent: job.agent, at })
}

export function handOffText(job, agent, at, reason) {
  tryTextAgent(job, at)
  if (job.acceptedAt) job.tried.at(-1).acceptedAt = job.acceptedAt
  if (agent.id === 'dot' && job.memoryAudience !== 'dot') {
    delete job.memoryPack
    delete job.memoryRefs
  }
  Object.assign(job, { agent: agent.id, status: 'queued', acceptedAt: null, startedAt: null,
    note: `${reason} Задача передана: ${agent.title}.` })
  Object.assign(job.items[0], { status: 'queued', error: null })
  tryTextAgent(job, at)
}

export function recoverJob(job, at, readAnswer, summarize) {
  if (job.status !== 'running' || job.workflow) return
  const answer = ['text', 'code'].includes(job.type) ? readAnswer() : null
  job.finishedAt = at
  if (answer !== null) {
    Object.assign(job, { status: 'done', doneBy: job.agent, note: null })
    Object.assign(job.items[0], { status: 'done', text: answer, ...(job.type === 'text' ? { summary: summarize(answer) } : {}) })
    return
  }
  job.status = 'interrupted'
  job.note = 'Служба перезапускалась во время задачи; автоматически не повторяется.'
  for (const item of job.items) if (item.status === 'running' || item.status === 'queued') item.status = 'interrupted'
}
