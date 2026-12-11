import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { checkPlan, parsePlan, PLAN_LIMITS } from './planCheck.mjs'
import { PROJECTS } from './router.mjs'

const VOICE_TTL_MS = 10 * 60_000
const PROPOSAL_MAX_MS = 30 * 60_000
const KEEP_FINISHED = 100
const KEEP_KEYS = 1000
const pending = plan => plan.status === 'proposing' || plan.status === 'checked'
const failure = (code, error) => ({ code, error })
const attempt = (fn, fallback) => { try { return fn() } catch { return fallback } }

function view(plan) {
  const { id, project, goal, status, createdAt, checkedAt, graphId, violations, proposals, proposalText } = plan
  return structuredClone({
    id, project, goal, status, createdAt, checkedAt, graphId, violations, proposals,
    ...(plan.rules !== undefined ? { rules: plan.rules } : {}),
    ...(proposalText !== undefined ? { preview: proposalText.slice(0, 300) } : {}),
    ...(['checked', 'approved'].includes(status) ? {
      nodes: plan.nodes, cost: plan.cost, fingerprint: plan.fingerprint, unverifiable: plan.unverifiable ?? [],
    } : {}),
  })
}

export function createPlanRunner({ state, save, launchProposal, jobView, cancelJob, context, graphs, canReadProject, now, nudge = () => {} }) {
  state.plans ??= []
  const keys = state.planKeys ??= {}
  const find = id => state.plans.find(plan => plan.id === id)
  const canRead = (project, owner) => canReadProject({ project, rulesProject: project }, owner)
  const visible = (plan, owner) => plan.owner === owner && canRead(plan.project, owner)
  const launching = new Set()
  let ticking = false

  function update(plan, fields) {
    const before = { ...plan }
    const plans = state.plans.slice()
    Object.assign(plan, fields)
    const finished = state.plans.filter(item => !pending(item))
    const dropped = new Set(finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED)))
    if (dropped.size) state.plans = state.plans.filter(item => !dropped.has(item))
    return () => {
      for (const key of Object.keys(fields)) if (!Object.hasOwn(before, key)) delete plan[key]
      Object.assign(plan, before)
      state.plans = plans
    }
  }

  function store(plan, fields) {
    const undo = update(plan, fields)
    try { save() } catch (error) { undo(); throw error }
  }

  const reject = (plan, violations, rules = decisionContext(plan).rules) =>
    store(plan, { status: 'rejected', violations, rules })

  function launch(plan, refine, proposalText, rules = decisionContext(plan).rules) {
    // The hub launch attaches the job to this record before its save. A stub may return only the id.
    const fields = { proposals: plan.proposals + 1, jobId: null, proposalStartedAt: now(), rules }
    if (proposalText !== undefined) Object.assign(fields, { proposalText, violations: refine.map(v => v.code) })
    const undo = update(plan, fields)
    launching.add(plan.id)
    try {
      const job = attempt(() => launchProposal(plan, refine), null)
      if (!job?.jobId) reject(plan, ['proposal-failed'], rules)
      else if (plan.jobId !== job.jobId) store(plan, { jobId: job.jobId })
    } catch (error) {
      undo()
      throw error
    } finally {
      launching.delete(plan.id)
    }
  }

  function create(body, client) {
    const owner = typeof client === 'string' ? client : client?.id
    if (!owner || client?.job?.graph || client?.graph || client?.job?.plan || client?.plan || client?.job?.graphVerify || client?.graphVerify)
      return failure(403, 'Задание не может создавать планы.')
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return failure(400, 'Нужен JSON-объект.')
    const { project, goal, requestKey } = body
    if (!PROJECTS.includes(project)) return failure(400, 'Укажите допустимый проект.')
    if (!canRead(project, owner)) return failure(403, 'Нет доступа к проекту.')
    if (typeof goal !== 'string' || !goal.trim() || goal.length > PLAN_LIMITS.maxGoal)
      return failure(400, `Нужна цель длиной до ${PLAN_LIMITS.maxGoal} знаков.`)
    if (typeof requestKey !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(requestKey))
      return failure(400, 'Нужен допустимый ключ запроса (requestKey).')
    for (const plan of state.plans) expire(plan)
    const keyId = `${owner}|${requestKey}`
    const signature = createHash('sha256').update(JSON.stringify([project, goal])).digest('hex')
    const existing = state.plans.find(plan => plan.owner === owner && plan.key === requestKey)
    if (existing || keys[keyId]) {
      if (existing?.signature === signature) return { code: 200, plan: view(existing) }
      return failure(409, 'Ключ запроса уже использован.')
    }
    if (state.plans.filter(pending).length >= PLAN_LIMITS.maxPending)
      return failure(429, 'Достигнут предел планов в ожидании.')

    const plan = {
      id: `p-${randomUUID()}`, owner, key: requestKey, signature, project, goal,
      status: 'proposing', createdAt: now(), proposals: 0, violations: [],
    }
    const before = state.plans.slice()
    const oldKeys = { ...keys }
    state.plans.push(plan)
    keys[keyId] = signature
    for (const old of Object.keys(keys).slice(0, Math.max(0, Object.keys(keys).length - KEEP_KEYS))) delete keys[old]
    try { launch(plan) } catch (error) {
      state.plans = before
      delete keys[keyId]
      Object.assign(keys, oldKeys)
      throw error
    }
    return { code: 201, plan: view(plan) }
  }

  function decisionContext(plan) {
    const { rules, ...ctx } = context(plan.project, plan.id)
    return { ctx, blocked: Boolean(rules?.reason), rules: rules && { mode: rules.mode, seq: rules.seq } }
  }

  function validate(text, ctx) {
    const parsed = parsePlan(text)
    if (!parsed.ok) return parsed
    // other waiting plans' and running plan graphs' attempts are already subtracted from ctx.executors[*].remaining by context()
    const result = checkPlan(parsed.plan, ctx)
    if (!result.ok) return result
    const violations = result.nodes.filter(node => {
      const kinds = ctx.executors[node.executor].kinds
      return kinds && !kinds.includes(node.kind)
    }).map(node => ({ code: 'kind-not-allowed', node: node.id }))
    return violations.length ? { ok: false, violations } : result
  }

  function expire(plan) {
    if (plan.status === 'checked' && Date.parse(now()) - Date.parse(plan.checkedAt) >= PLAN_LIMITS.ttlMs)
      store(plan, { status: 'expired', rules: decisionContext(plan).rules })
  }

  function tick() {
    if (ticking) return
    ticking = true
    try {
      for (const plan of state.plans.filter(pending)) {
        expire(plan)
        if (plan.status !== 'proposing' || launching.has(plan.id)) continue
        const job = plan.jobId && attempt(() => jobView(plan.jobId), null)
        if (!job || (job.final && !job.ok)) reject(plan, ['proposal-failed'])
        else if (!job.final) {
          if (Date.parse(now()) - Date.parse(plan.proposalStartedAt) >= PROPOSAL_MAX_MS) {
            reject(plan, ['proposal-timeout'])
            attempt(() => cancelJob(plan.jobId))
          } else if (job.queued) attempt(nudge)
        } else {
          const text = typeof job.result === 'string' ? job.result.trim() : ''
          const proposalText = text.slice(0, PLAN_LIMITS.maxProposalChars)
          const { ctx, blocked, rules } = decisionContext(plan)
          const result = blocked ? { ok: false, violations: [{ code: 'rules-blocked' }] }
            : text.length > PLAN_LIMITS.maxProposalChars
            ? { ok: false, violations: [{ code: 'too-long' }] }
            : validate(text, ctx)
          if (result.ok) {
            const { nodes, fingerprint, cost, unverifiable } = result
            store(plan, { status: 'checked', proposalText, checkedAt: now(), nodes, fingerprint, cost, unverifiable, violations: [], rules })
          } else if (!blocked && plan.proposals < PLAN_LIMITS.proposals) {
            launch(plan, result.violations.map(({ code }) => ({ code })), proposalText, rules)
          } else {
            store(plan, { status: 'rejected', proposalText, violations: result.violations.map(v => v.code), rules })
          }
        }
      }
    } finally {
      ticking = false
    }
  }

  function approve(id, client, authorize = () => true, voiceOffer) {
    const owner = typeof client === 'string' ? client : client?.id
    if (client?.job?.graph || client?.graph || client?.job?.plan || client?.plan || client?.job?.graphVerify || client?.graphVerify)
      return failure(403, 'Задание не может одобрять планы.')
    const plan = find(id)
    // Approval requires the original plan record even after its request key has been evicted.
    if (!plan || plan.owner !== owner) return failure(410, 'План больше недоступен.')
    if (plan.nodes?.some(node => ['qwen', 'codex'].includes(node.executor)) && !authorize('jobs:code'))
      return failure(403, 'Нет доступа.')
    expire(plan)
    if (!canRead(plan.project, owner)) {
      if (plan.status === 'checked') reject(plan, ['no-project-rights'])
      return failure(403, 'Нет доступа к проекту.')
    }
    if (plan.status === 'approved') {
      // Return the original graph ID even if both the graph and its request key were pruned.
      return { code: 200, plan: view(plan), graph: graphs.get?.(plan.graphId, owner) ?? { id: plan.graphId } }
    }
    if (plan.status !== 'checked') return failure(409, 'План недоступен для одобрения.')
    const { ctx, blocked, rules } = decisionContext(plan)
    if (blocked) {
      reject(plan, ['rules-blocked'], rules)
      return { ...failure(409, 'План не прошёл повторную проверку.'), plan: view(plan) }
    }
    const checked = validate(plan.proposalText, ctx)
    const unverifiable = plan.unverifiable ?? []
    if (!checked.ok || checked.fingerprint !== plan.fingerprint ||
        JSON.stringify(checked.unverifiable) !== JSON.stringify(unverifiable)) {
      reject(plan, checked.ok ? ['fingerprint-changed'] : checked.violations.map(v => v.code), rules)
      return { ...failure(409, 'План не прошёл повторную проверку.'), plan: view(plan) }
    }
    const approved = graph => ({ status: 'approved', graphId: graph.id, rules, ...(voiceOffer ? { voiceOffer } : {}) })
    const result = graphs.create({ project: plan.project, nodes: checked.nodes, requestKey: `plan-${id}` }, client,
      graph => update(plan, approved(graph)), unverifiable)
    if (!result.graph || ![200, 201].includes(result.code)) {
      store(plan, { rules })
      return result
    }
    if (plan.status !== 'approved') store(plan, approved(result.graph))
    return { code: result.code, plan: view(plan), graph: result.graph }
  }

  function cancel(id, voiceOffer) {
    const plan = find(id)
    if (!plan) return false
    expire(plan)
    if (plan.status !== 'checked') return false
    store(plan, { status: 'cancelled', rules: decisionContext(plan).rules, ...(voiceOffer ? { voiceOffer } : {}) })
    return view(plan)
  }

  function voiceHash(plan, seq, token) {
    return createHash('sha256').update(JSON.stringify([plan.id, plan.fingerprint, plan.owner, seq, token, ...(plan.unverifiable?.length ? [plan.unverifiable] : [])])).digest()
  }

  function voiceOffer({ id }, owner) {
    const offeredAt = Date.parse(now())
    const matches = state.plans.filter(plan => plan.status === 'checked' && visible(plan, owner) &&
      (id === undefined || plan.id === id) && offeredAt < Date.parse(plan.checkedAt) + PLAN_LIMITS.ttlMs)
    if (!matches.length) return { reason: 'missing' }
    if (matches.length > 1) return { reason: 'ambiguous' }
    const [plan] = matches
    const seq = decisionContext(plan).rules?.seq
    const expiresAt = new Date(Math.min(offeredAt + VOICE_TTL_MS, Date.parse(plan.checkedAt) + PLAN_LIMITS.ttlMs)).toISOString()
    const token = randomBytes(32).toString('hex')
    store(plan, { voiceOffer: { hash: voiceHash(plan, seq, token).toString('hex'), seq, expiresAt } })
    const nodes = plan.nodes.map(node => ({ goal: node.goal.slice(0, 200) }))
    const ids = [...(plan.unverifiable ?? [])]
    return { id: plan.id, token, expiresAt, nodes, count: nodes.length, unverifiable: { count: ids.length, ids } }
  }

  function voiceDecision({ id, token, decision }, owner, authorize) {
    const plan = find(id)
    const offer = plan?.voiceOffer
    const conflict = reason => ({ code: 409, reason })
    if (!plan || !visible(plan, owner) || !/^[a-f0-9]{64}$/.test(offer?.hash ?? '') ||
        typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || !['approve', 'reject'].includes(decision) ||
        !timingSafeEqual(voiceHash(plan, offer.seq, token), Buffer.from(offer.hash, 'hex')))
      return conflict('invalid')
    if (!(Date.parse(now()) < Date.parse(offer.expiresAt))) return conflict('expired')
    if (offer.seq !== decisionContext(plan).rules?.seq) return conflict('invalid')
    if (offer.decision) {
      if (offer.decision !== 'approve' || decision !== 'approve' || plan.status !== 'approved') return conflict('used')
      const result = approve(id, owner, authorize)
      return result.graph ? { ...result, replay: true } : result
    }
    if (plan.status !== 'checked') return conflict('invalid')
    const consumed = { ...offer, decision }
    if (decision === 'reject') {
      const cancelled = cancel(id, consumed)
      return cancelled ? { code: 200, plan: cancelled } : conflict('expired')
    }
    const result = approve(id, owner, authorize, consumed)
    if (!result.graph && result.code !== 403) store(plan, { voiceOffer: consumed })
    return result
  }

  function recoverOnStart() {
    for (const plan of state.plans.filter(pending)) {
      expire(plan)
      if (plan.status === 'proposing' && (!plan.jobId || !attempt(() => jobView(plan.jobId), null)))
        reject(plan, ['unknown-outcome'])
    }
    if (state.plans.filter(plan => !pending(plan)).length > KEEP_FINISHED) store(state.plans.at(-1), {})
  }

  return {
    create, tick, approve, cancel, voiceOffer, voiceDecision, recoverOnStart,
    get(id, owner) {
      const plan = find(id)
      return plan && visible(plan, owner) ? view(plan) : null
    },
    list: owner => state.plans.filter(plan => visible(plan, owner)).slice(-50).map(view),
  }
}
