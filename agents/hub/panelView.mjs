// What the «Юг-Трансфер» panel may read: helpers, queues, jobs and their results. Read-only by construction — the
// panel's key reaches these two addresses and nothing else. Plans and graphs stay with their creator: only their state
// is listed, never their text.
import { looksSecret } from './registry.mjs'

const hiddenTitle = 'План или граф — подробности в JARVIS'
const hidden = (job) => Boolean(job.graph || job.plan || job.graphVerify)
const text = (value, limit) => {
  if (typeof value !== 'string') return null
  const cut = value.slice(0, limit)
  return looksSecret(cut) ? cut.split('\n').map((line) => (looksSecret(line) ? '[скрыто: похоже на ключ]' : line)).join('\n') : cut
}

const row = (job) => ({
  id: job.id, agent: job.agent, type: job.type, status: job.status, by: job.by, project: job.project ?? null,
  createdAt: job.createdAt ?? null, startedAt: job.startedAt ?? null, finishedAt: job.finishedAt ?? null,
  hidden: hidden(job),
  title: hidden(job) ? hiddenTitle : text(job.task, 160),
  note: hidden(job) ? null : text(job.note, 200),
})

export function panelOverview(jobs, agents, at, limit = 100) {
  const queues = {}
  for (const job of jobs) queues[job.status] = (queues[job.status] ?? 0) + 1
  const byAgent = {}
  for (const job of jobs) {
    const a = (byAgent[job.agent] ??= { total: 0, done: 0, failed: 0, queued: 0, running: 0 })
    a.total += 1
    if (Object.hasOwn(a, job.status)) a[job.status] += 1
  }
  return {
    at,
    agents: agents.map((a) => ({
      id: a.id, title: a.title, role: a.role, capabilities: a.capabilities, status: a.status, verdict: a.verdict,
      verdictText: a.verdictText, lastRun: a.lastRun ? { at: a.lastRun.at, ok: a.lastRun.ok } : null, queued: a.queued,
      busy: a.busy, jobs: byAgent[a.id] ?? { total: 0, done: 0, failed: 0, queued: 0, running: 0 },
    })),
    queues,
    jobs: jobs.slice(-limit).reverse().map(row),
  }
}

export function panelJob(job) {
  return {
    ...row(job),
    task: hidden(job) ? null : text(job.task, 4000),
    items: hidden(job) ? [] : (job.items ?? []).map((i) => ({
      n: i.n, status: i.status, summary: text(i.summary, 1000), text: text(i.text, 100_000), error: text(i.error, 500),
    })),
  }
}
