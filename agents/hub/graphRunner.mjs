import { createHash, randomUUID } from 'node:crypto'
import { LIMITS, GraphError, createGraph, cascade, nextBatch, inputsOf, markRunning, settle, cancelGraph, recover, viewOf } from './graph.mjs'
import { PROJECTS } from './router.mjs'

const open = graph => ['running', 'cancelling'].includes(graph.status)
const failure = (code, error) => ({ code, error })
const view = graph => structuredClone(viewOf(graph))

// Nothing waits forever: a running node is failed after NODE_MAX_MS (its job is asked to stop), a cancelling graph is closed after CANCEL_GRACE_MS.
export const NODE_MAX_MS = 3 * 3_600_000
export const CANCEL_GRACE_MS = 5 * 60_000

const attempt = (fn, fallback) => { try { return fn() } catch { return fallback } }

export function createGraphRunner({ state, save, launchText, jobView, cancelJob, now, canReadProject, nodeMaxMs = NODE_MAX_MS, cancelGraceMs = CANCEL_GRACE_MS, nudge = () => {} }) {
  state.graphs ??= []
  const find = id => state.graphs.find(graph => graph.id === id)
  const canRead = (project, owner) => canReadProject({ project, rulesProject: project }, owner)
  const visible = (graph, owner) => graph.owner === owner && canRead(graph.project, owner)
  let ticking = false
  // Finished graphs are kept for a while (results, idempotency keys), then the oldest are dropped: the state never grows without bound.
  const KEEP_FINISHED = 100
  function prune() {
    const finished = state.graphs.filter(graph => !open(graph))
    for (const graph of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) state.graphs.splice(state.graphs.indexOf(graph), 1)
  }

  // A caller may stage a related state change for the same snapshot and return its rollback.
  function create(body, client, stage) {
    const owner = typeof client === 'string' ? client : client?.id
    if (!owner || client?.job?.graph || client?.graph || client?.job?.plan || client?.plan)
      return failure(403, 'Узел графа не может создавать графы.')
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return failure(400, 'Нужен JSON-объект.')
    if (Object.hasOwn(body, 'graph') || Object.hasOwn(body, 'parentGraph') || Object.hasOwn(body, 'plan') || Object.hasOwn(body, 'parentPlan'))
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
      // A save can throw after publishing the snapshot. Retrying approval must reuse its graph ID.
      const id = requestKey.startsWith('plan-')
        ? createHash('sha256').update(JSON.stringify([owner, requestKey])).digest('hex').slice(0, 32)
        : randomUUID()
      graph = createGraph({ id: `g-${id}`, owner, project, nodes, createdAt: now(), key: requestKey })
    } catch (error) {
      return failure(400, error instanceof GraphError ? error.message : 'Некорректный план.')
    }
    const fingerprint = createHash('sha256').update(JSON.stringify([project, graph.nodes])).digest('hex')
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

  function tick() {
    if (ticking) return
    ticking = true
    try {
      for (const graph of state.graphs.filter(open)) {
        for (const node of graph.nodes) {
          if (node.state !== 'running') continue
          let job = attempt(() => jobView(node.jobId), null)
          if (graph.status === 'cancelling' && job && !job.final) {
            attempt(() => cancelJob(node.jobId))
            job = attempt(() => jobView(node.jobId), null)
          }
          if (!job || job.final) {
            settle(graph, node.id, job ?? { ok: false, reason: 'unknown-outcome' })
            save()
          } else {
            // a node job still waiting in the queue: ask the dispatcher to look again (a wake-up can be lost), cheap and idempotent
            if (job.queued) attempt(() => nudge())
            // The clock starts when the node is first watched here if its dates are missing or invalid (old state): nothing is exempt.
            const cancelling = graph.status === 'cancelling'
            const since = cancelling ? (graph.cancellingAt ??= now()) : (Number.isFinite(Date.parse(node.startedAt)) ? node.startedAt : (node.startedAt = now()))
            if (!(Date.parse(now()) - Date.parse(since) > (cancelling ? cancelGraceMs : nodeMaxMs))) continue
            // a job that outlives its budget (or a cancel it ignores) no longer holds the node and the graph
            attempt(() => cancelJob(node.jobId))
            settle(graph, node.id, { ok: false, reason: cancelling ? 'cancel-timeout' : 'node-timeout' })
            save()
          }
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
    const wasRunning = graph.status === 'running'
    const running = cancelGraph(graph, now())
    if (wasRunning) save()
    for (const node of running) {
      const job = attempt(() => jobView(node.jobId), null)
      if (job && !job.final) attempt(() => cancelJob(node.jobId))
      const outcome = attempt(() => jobView(node.jobId), null)
      if (!outcome || outcome.final) {
        settle(graph, node.id, outcome ?? { ok: false, reason: 'unknown-outcome' })
        save()
      }
    }
    return view(graph)
  }

  function recoverOnStart() {
    for (const graph of state.graphs.filter(open)) {
      const jobs = new Map(graph.nodes.filter(node => node.state === 'running').map(node => [node.jobId, attempt(() => jobView(node.jobId), null)]))
      if (recover(graph, jobs)) save()
      if (graph.status === 'cancelling') cancel(graph.id)
    }
  }

  return {
    create, tick, cancel, recoverOnStart,
    get(id, owner) {
      const graph = find(id)
      return graph && (owner === undefined || visible(graph, owner)) ? view(graph) : null
    },
    list: owner => state.graphs.filter(graph => owner === undefined || visible(graph, owner)).slice(-50).map(view),
  }
}
