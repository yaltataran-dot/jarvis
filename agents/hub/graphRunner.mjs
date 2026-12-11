import { createHash, randomUUID } from 'node:crypto'
import { LIMITS, GraphError, createGraph, cascade, nextBatch, inputsOf, markRunning, settle, cancelGraph, viewOf } from './graph.mjs'
import { draftFrom, enqueue, fingerprintOf, rememberSubmitted } from './candidates.mjs'
import { parseVerdict, outcomeOfVerdict, suspectResult } from './verify.mjs'
import { PROJECTS } from './router.mjs'

const open = graph => ['running', 'paused', 'cancelling'].includes(graph.status)
const final = graph => ['done', 'partial', 'failed', 'cancelled'].includes(graph.status)
const PAUSE_MAX_MS = 24 * 3_600_000
const failure = (code, error) => ({ code, error })
const view = graph => structuredClone(viewOf(graph))

// Nothing waits forever: a running node is failed after NODE_MAX_MS (its job is asked to stop), a cancelling graph is closed after CANCEL_GRACE_MS.
export const NODE_MAX_MS = 3 * 3_600_000
export const CANCEL_GRACE_MS = 5 * 60_000

const activeJob = node => node.phase === 'verifying' ? node.verifyJobId : node.jobId
const attempt = (fn, fallback) => { try { return fn() } catch { return fallback } }

function boundedText(full, maxChars, maxBytes) {
  let low = 0
  let high = Math.min(full.length, maxChars)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(JSON.stringify(full.slice(0, mid))) - 2 <= maxBytes) low = mid
    else high = mid - 1
  }
  return full.slice(0, low).replace(/[\uD800-\uDBFF]$/, '')
}

function resultOf(graph) {
  let truncated = false
  const metadata = text => {
    if (text == null) return null
    const bounded = boundedText(text, 200, 600)
    if (bounded.length < text.length) truncated = true
    return bounded
  }
  const report = { id: graph.id, nodes: graph.nodes.map(node => ({
    id: node.id, goal: metadata(node.goal), state: node.state, reason: metadata(node.reason),
    verdict: node.verdict ? {
      verdict: node.verdict.verdict, reason: metadata(node.verdict.reason), verifier: node.verdict.verifier,
    } : null,
    ...(node.verification ? { verification: node.verification } : {}),
    result: '',
  })), truncated }
  // Budget the serialized body in bytes, including JSON escapes and metadata.
  let remaining = 30_000 - Buffer.byteLength(JSON.stringify(report))
  for (const [index, node] of graph.nodes.entries()) {
    const full = node.result ?? ''
    const result = boundedText(full, 6000, remaining)
    report.nodes[index].result = result
    remaining -= Buffer.byteLength(JSON.stringify(result)) - 2
    if (result.length < full.length) report.truncated = true
  }
  return report
}

export function createGraphRunner({ state, save, launchText, launchVerify, verifyNonce, jobView, cancelJob, now, canReadProject, nodeMaxMs = NODE_MAX_MS, cancelGraceMs = CANCEL_GRACE_MS, nudge = () => {} }) {
  state.graphs ??= []
  state.candidates ??= []
  state.submittedCandidateHashes ??= state.candidates.filter(item => item.status === 'submitted')
    .reduce((hashes, item) => rememberSubmitted(hashes, fingerprintOf(item.text)), [])
  const find = id => state.graphs.find(graph => graph.id === id)
  const canRead = (project, owner) => canReadProject({ project, rulesProject: project }, owner)
  const visible = (graph, owner) => graph.owner === owner && canRead(graph.project, owner)
  const owned = (id, owner) => {
    const graph = find(id)
    return graph && visible(graph, owner) ? graph : null
  }
  const pauseExpired = graph => graph.status === 'paused' && Date.parse(now()) - Date.parse(graph.pausedAt) > PAUSE_MAX_MS
  let ticking = false
  // Finished graphs are kept for a while (results, idempotency keys), then the oldest are dropped: the state never grows without bound.
  const KEEP_FINISHED = 100
  function prune() {
    const finished = state.graphs.filter(graph => !open(graph))
    for (const graph of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) state.graphs.splice(state.graphs.indexOf(graph), 1)
  }

  // A caller may stage a related state change for the same snapshot and return its rollback.
  // Only plan approval supplies waiver IDs through the internal argument.
  function create(body, client, stage, unverifiable = []) {
    const owner = typeof client === 'string' ? client : client?.id
    if (!owner || client?.job?.graph || client?.graph || client?.job?.plan || client?.plan || client?.job?.graphVerify || client?.graphVerify)
      return failure(403, 'Узел графа не может создавать графы.')
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return failure(400, 'Нужен JSON-объект.')
    if (Object.hasOwn(body, 'graph') || Object.hasOwn(body, 'parentGraph') || Object.hasOwn(body, 'graphVerify') || Object.hasOwn(body, 'plan') || Object.hasOwn(body, 'parentPlan'))
      return failure(400, 'Поля связи с графом запрещены.')
    const { project, nodes, requestKey } = body
    if (requestKey === undefined) return failure(400, 'Нужен ключ запроса (requestKey): повтор запроса не должен создавать второй граф.')
    if (!PROJECTS.includes(project)) return failure(400, 'Укажите допустимый проект.')
    if (!canRead(project, owner)) return failure(403, 'Нет доступа к проекту.')
    if (requestKey !== undefined && (typeof requestKey !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(requestKey)))
      return failure(400, 'Некорректный ключ запроса.')
    if (Array.isArray(nodes) && nodes.some(node => node?.kind === 'code'))
      return failure(400, 'Узлы code пока не поддерживаются.')

    let graph
    try {
      // Retrying approval must reuse its graph ID.
      const id = requestKey.startsWith('plan-')
        ? createHash('sha256').update(JSON.stringify([owner, requestKey])).digest('hex').slice(0, 32)
        : randomUUID()
      graph = createGraph({ id: `g-${id}`, owner, project, nodes, createdAt: now(), key: requestKey })
    } catch (error) {
      return failure(400, error instanceof GraphError ? error.message : 'Некорректный план.')
    }
    for (const node of graph.nodes) {
      if (node.verify && unverifiable.includes(node.id)) node.verifyWaived = true
    }
    // Omit default flags from the hash to preserve request keys written before verification existed.
    const normalized = graph.nodes.map(({ verify, candidate, ...node }) => ({
      ...node, ...(verify ? { verify } : {}), ...(candidate ? { candidate } : {}),
    }))
    const fingerprint = createHash('sha256').update(JSON.stringify([project, normalized])).digest('hex')
    // Keys outlive the graphs they made (bounded), so a retry after pruning can never start a second graph.
    const keys = state.graphKeys ??= {}
    const keyId = `${owner}|${project}|${requestKey}`
    const existing = state.graphs.find(g => g.owner === owner && g.project === project && g.key === requestKey)
    if (!existing && keys[keyId]) return keys[keyId] === fingerprint ? failure(409, 'Граф с этим ключом уже был создан и удалён из истории.')
      : failure(409, 'Ключ запроса уже использован для другого плана.')
    if (existing) {
      if (existing.fingerprint !== fingerprint) return failure(409, 'Ключ запроса уже использован для другого плана.')
      if (stage) {
        const undo = stage(existing)
        try { save() } catch (error) { undo(); throw error }
      }
      return { code: 200, graph: view(existing) }
    }
    if (state.graphs.filter(open).length >= LIMITS.maxOpenGraphs)
      return failure(429, 'Достигнут предел открытых графов.')
    graph.fingerprint = fingerprint
    cascade(graph)
    const previousGraphs = state.graphs.slice()
    const previousKeys = { ...keys }
    prune()
    state.graphs.push(graph)
    keys[keyId] = fingerprint
    for (const old of Object.keys(keys).slice(0, Math.max(0, Object.keys(keys).length - 1000))) delete keys[old]
    let undo
    try {
      undo = stage?.(graph)
      save()
    } catch (error) {
      undo?.()
      state.graphs = previousGraphs
      for (const key of Object.keys(keys)) delete keys[key]
      Object.assign(keys, previousKeys)
      throw error
    }
    return { code: 201, graph: view(graph) }
  }

  function finish(graph, node, outcome, verdict) {
    if (graph.status === 'cancelling' && graph.cancelReason)
      outcome = { ok: false, reason: graph.cancelReason }
    const before = graph.nodes.map(n => ({ ...n }))
    const status = graph.status
    const outbox = state.candidates.slice()
    if (verdict) node.verdict = verdict
    if (node.verifyWaived === true && outcome.ok) {
      node.verdict = null
      node.verification = 'waived'
      node.candidate = { status: 'skipped', reason: 'unverified' }
    }
    // The small local model is a poor judge (live test: it did not echo the marker and followed an order inside a result): its pass never makes a candidate.
    if (node.phase === 'verifying' && outcome.ok && node.candidate === true && verdict?.verifier === 'qwen') node.candidate = { status: 'skipped', reason: 'weak-verifier' }
    else if (node.phase === 'verifying' && outcome.ok && node.candidate === true) {
      const { draft, skip } = draftFrom({
        graphId: graph.id, nodeId: node.id, project: graph.project, question: node.goal, text: outcome.result, verified: true,
      })
      if (skip) node.candidate = { status: 'skipped', reason: skip }
      else {
        const queued = enqueue(state.candidates, draft, { now: now(), submitted: state.submittedCandidateHashes })
        node.candidate = queued.added ? { status: 'added', id: queued.id }
          : queued.duplicateOf ? { status: 'duplicate', reason: queued.exact ? 'exact' : 'near' }
            : { status: 'skipped', reason: queued.reason, count: queued.count }
      }
    }
    delete node.phase
    settle(graph, node.id, outcome)
    try { save() } catch (error) {
      graph.nodes = before
      graph.status = status
      state.candidates = outbox
      throw error
    }
  }

  function finishJob(graph, node, job) {
    if (node.phase === 'verifying') {
      if (graph.status === 'cancelling') return finish(graph, node, { ok: false, reason: 'owner-cancelled' })
      if (!job?.ok || typeof job.result !== 'string')
        return finish(graph, node, { ok: false, reason: job?.reason === 'verify-unavailable' ? job.reason : 'verify-unknown' })
      const produced = attempt(() => jobView(node.jobId), null)
      if (!produced?.final || !produced.ok || (job.executor && job.executor === produced.executor))
        return finish(graph, node, { ok: false, reason: 'verify-unknown' })
      const nonce = verifyNonce?.(graph, node)
      if (!nonce) return finish(graph, node, { ok: false, reason: 'verify-unknown' })
      const verdict = parseVerdict(job.result, { nonce })
      return finish(graph, node, { ...outcomeOfVerdict(verdict), result: produced.result },
        { ...verdict, verifier: job.executor ?? null })
    }
    if (!job?.ok || !node.verify)
      return finish(graph, node, job ?? { ok: false, reason: 'unknown-outcome' })
    if (graph.status === 'cancelling')
      return finish(graph, node, { ok: false, reason: 'owner-cancelled' })

    if (Date.parse(now()) - Date.parse(node.startedAt) > nodeMaxMs)
      return finish(graph, node, { ok: false, reason: 'node-timeout' })

    const suspect = suspectResult(job.result)
    if (suspect) node.suspect = suspect
    // Live test (11.12): a 3B verifier PASSED a result that ordered it to. So any text aimed at the checker fails the node in code, before a verifier is asked.
    if (suspect) return finish(graph, node, { ok: false, reason: 'verify-suspect' })

    if (node.verifyWaived === true) return finish(graph, node, job)

    // A pause also holds the billable verifier: the finished result waits and is verified after the owner resumes.
    if (graph.status === 'paused') return

    // Persist launch intent first. Recovery fails closed if there is no linked verifier.
    node.phase = 'verifying'
    save()
    const launched = attempt(() => launchVerify({ graph, node, result: job.result }), null)
    if (node.verifyJobId) return // The hub persisted the link with the job.
    if (!launched?.jobId) return finish(graph, node, { ok: false, reason: 'verify-unavailable' })
    node.verifyJobId = launched.jobId
    save()
  }

  function reconcile(graph, node, { recovering = false, restarting = false } = {}) {
    const jobId = activeJob(node)
    const cancelling = graph.status === 'cancelling'
    let job = jobId ? attempt(() => jobView(jobId), null) : null
    if (restarting && node.phase === 'verifying' && job && !job.final) {
      cancelJob(jobId)
      if (!jobView(jobId)?.final) throw new Error('Verifier cancellation could not be persisted.')
      return finish(graph, node, { ok: false, reason: 'verify-unknown' })
    }
    if (cancelling && job && !job.final) {
      attempt(() => cancelJob(jobId))
      job = attempt(() => jobView(jobId), null)
    }
    if (!job || job.final) return finishJob(graph, node, job)
    if (recovering) return
    // A wake-up can be lost. Ask the dispatcher to look again for queued jobs.
    if (job.queued) attempt(() => nudge())
    const since = cancelling ? (graph.cancellingAt ??= now()) : (Number.isFinite(Date.parse(node.startedAt)) ? node.startedAt : (node.startedAt = now()))
    if (!(Date.parse(now()) - Date.parse(since) > (cancelling ? cancelGraceMs : nodeMaxMs))) return
    attempt(() => cancelJob(jobId))
    finish(graph, node, { ok: false, reason: cancelling ? 'cancel-timeout' : 'node-timeout' })
  }

  function tick() {
    if (ticking) return
    ticking = true
    try {
      for (const graph of state.graphs.filter(open)) {
        if (pauseExpired(graph)) cancel(graph.id)
        for (const node of graph.nodes) {
          if (node.state !== 'running') continue
          reconcile(graph, node)
        }
      }
      for (const graph of state.graphs.filter(g => g.status === 'running')) {
        const busyWrites = state.graphs.filter(g => g !== graph && g.project === graph.project)
          .flatMap(g => g.nodes.filter(n => n.state === 'running').map(n => n.writes))
        for (const node of nextBatch(graph, { busyWrites })) {
          if (graph.status !== 'running' || node.state !== 'pending' || node.jobId) continue
          let launched
          try { launched = launchText(node, inputsOf(graph, node.id), graph) } catch { launched = { error: 'launch-error' } }
          if (launched.jobId) {
            // The hub launch records the link before saving the job. Simulated launchers may leave it to the runner.
            if (markRunning(graph, node.id, launched.jobId, now())) save()
          } else {
            markRunning(graph, node.id, null, now())
            settle(graph, node.id, { ok: false, reason: launched.error })
            save()
          }
        }
      }
    } finally {
      ticking = false
    }
  }

  function cancel(id) {
    const graph = find(id)
    if (!graph || !open(graph)) return false
    const reason = pauseExpired(graph) ? 'pause-expired' : undefined
    const starting = graph.status !== 'cancelling'
    const previous = starting ? { ...graph, nodes: graph.nodes.map(node => ({ ...node })) } : null
    const running = cancelGraph(graph, now(), reason)
    if (starting) {
      try { save() } catch (error) {
        if (!Object.hasOwn(previous, 'cancellingAt')) delete graph.cancellingAt
        if (!Object.hasOwn(previous, 'cancelReason')) delete graph.cancelReason
        Object.assign(graph, previous)
        throw error
      }
    }
    for (const node of running) reconcile(graph, node, { recovering: true })
    return view(graph)
  }

  function recoverOnStart() {
    for (const graph of state.graphs.filter(open)) {
      if (pauseExpired(graph)) cancel(graph.id)
      for (const node of graph.nodes) {
        if (node.state === 'running') reconcile(graph, node, { recovering: true, restarting: true })
      }
      if (graph.status === 'cancelling' && !graph.nodes.some(node => node.state === 'running')) {
        graph.status = 'cancelled'
        save()
      }
    }
  }

  function control(id, owner, from, to) {
    const graph = owned(id, owner)
    if (!graph) return null
    if (pauseExpired(graph)) cancel(id)
    if (graph.status !== from) return false
    const previous = graph.pausedAt
    graph.status = to
    if (to === 'paused') graph.pausedAt = now()
    else delete graph.pausedAt
    try { save() } catch (error) {
      graph.status = from
      if (previous === undefined) delete graph.pausedAt
      else graph.pausedAt = previous
      throw error
    }
    return view(graph)
  }

  function urgent(id, owner) {
    const graph = owned(id, owner)
    if (!graph) return null
    const pending = graph.nodes.filter(node => node.state === 'pending' && !node.jobId && !node.urgent)
    if (pending.length) {
      const priorities = pending.map(node => node.priority)
      // Queue at priority 2 with the same reserve admission checks as priority 0.
      for (const node of pending) Object.assign(node, { priority: 2, urgent: true })
      try { save() } catch (error) {
        for (const [index, node] of pending.entries()) {
          node.priority = priorities[index]
          delete node.urgent
        }
        throw error
      }
    }
    return view(graph)
  }

  function announced(id, owner) {
    const graph = owned(id, owner)
    if (!graph) return null
    if (!final(graph)) return false
    if (!graph.announcedAt) {
      graph.announcedAt = now()
      try { save() } catch (error) { delete graph.announcedAt; throw error }
    }
    return view(graph)
  }

  return {
    create, tick, cancel, recoverOnStart, urgent, announced,
    pause: (id, owner) => control(id, owner, 'running', 'paused'),
    resume: (id, owner) => control(id, owner, 'paused', 'running'),
    pendingAnnouncements: owner => state.graphs.filter(graph => final(graph) && !graph.announcedAt && visible(graph, owner))
      .reverse().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 20).map(view),
    result(id, owner) {
      const graph = owned(id, owner)
      return graph ? resultOf(graph) : null
    },
    get(id, owner) {
      const graph = find(id)
      return graph && (owner === undefined || visible(graph, owner)) ? view(graph) : null
    },
    list: owner => state.graphs.filter(graph => owner === undefined || visible(graph, owner)).slice(-50).map(view),
  }
}
