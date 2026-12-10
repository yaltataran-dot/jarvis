// 5.4 — routing by code. Pure functions: no I/O, no clock, no state. The hub passes in the registry views
// (registry.mjs projectHelper output) and gets back an ordered list of helpers with a coded reason for every skip.
// The model never chooses an executor; this module only reorders helpers the configuration already allows.

export const WRITE_KINDS = Object.freeze(['code', 'fix', 'test'])
export const SIMPLE_KINDS = Object.freeze(['analyze', 'docs', 'text', 'research'])
export const PROJECTS = Object.freeze(['tech', 'helpers', 'jarvis', 'yug-transfer'])
export const SKIP = Object.freeze({
  notAuto: 'not-auto', noCategory: 'no-category', unavailable: 'unavailable', hold: 'hold', limit: 'limit',
  reserve: 'reserve', notSandboxed: 'not-sandboxed', excluded: 'excluded', unknownHelper: 'unknown-helper', noRights: 'no-rights',
})
const BAD_STATUS = new Set(['down', 'unknown', 'unavailable', 'unauthorized', 'offline', 'waiting', 'limited'])

/** Day-limit figure that applies to this kind for this helper, or null when the hub does not count it. */
function remainingFor(view, kind) {
  const unit = kind === 'images' ? 'images' : kind === 'text' && view.descriptor.id === 'gpt' ? 'text-tasks' : 'code-attempts'
  const found = view.limits?.daily?.find(limit => limit.unit === unit)
  return found ? found.remaining : null
}

/** Why this helper cannot take the task now, or null when it can. */
export function skipReason(view, { kind, critical = false, priority = 1, reserve = 0, exclude = [], canReadProject = () => true }) {
  const { descriptor } = view
  if (exclude.includes(descriptor.id)) return SKIP.excluded
  if (!canReadProject(descriptor.id)) return SKIP.noRights
  if (descriptor.execution.mode !== 'auto') return SKIP.notAuto
  if (!descriptor.categories.includes(kind)) return SKIP.noCategory
  if (WRITE_KINDS.includes(kind) && !descriptor.security.includes('sandboxed')) return SKIP.notSandboxed
  if (view.hold) return SKIP.hold
  if (view.limits?.limitedCategories?.includes(kind)) return SKIP.limit
  if (BAD_STATUS.has(view.status)) return SKIP.unavailable
  const remaining = remainingFor(view, kind)
  if (remaining !== null) {
    if (remaining <= 0) return SKIP.limit
    // Background (priority 0) work never takes the last attempts kept for the owner's own tasks.
    if (!critical && priority === 0 && reserve > 0 && remaining <= reserve) return SKIP.reserve
  }
  return null
}

/** Failure rate of a helper for a kind from the registry statistics; null when there are too few runs to say. */
export const STATS_MAX_AGE_MS = 30 * 24 * 3600 * 1000
export function failureRate(view, kind, minSample, now = Date.now()) {
  const outcomes = view.stats?.categories?.[kind]
  if (!outcomes) return null
  // The statistics are cumulative; old figures must not steer routing forever: the helper needs a recent run.
  const last = Math.max(Date.parse(view.stats.lastSuccess) || 0, Date.parse(view.stats.lastFailure) || 0)
  if (last && now - last > STATS_MAX_AGE_MS) return null
  let total = 0
  let bad = 0
  for (const [outcome, entry] of Object.entries(outcomes)) {
    const count = Number.isSafeInteger(entry?.count) ? entry.count : 0
    if (outcome === 'cancelled') continue
    total += count
    if (outcome !== 'success') bad += count
  }
  return total >= minSample ? bad / total : null
}

/**
 * @param {object} input
 * @param {string} input.kind        task kind (a registry category)
 * @param {string[]} input.baseOrder helpers the configuration allows for this kind, in preference order
 * @param {object[]} input.views     registry views (projectHelper output with descriptor.id)
 * @returns {{order: string[], chosen: string|null, skipped: {id: string, reason: string}[], promoted: string|null}}
 */
export function routeTask({ kind, baseOrder, views, critical = false, priority = 1, reserve = 0, exclude = [], canReadProject, minSample = 5, margin = 0.3, now = Date.now() }) {
  const byId = new Map(views.map(view => [view.descriptor.id, view]))
  const skipped = []
  const usable = []
  for (const id of baseOrder) {
    const view = byId.get(id)
    if (!view) { skipped.push({ id, reason: SKIP.unknownHelper }); continue }
    const reason = skipReason(view, { kind, critical, priority, reserve, exclude, canReadProject })
    if (reason) skipped.push({ id, reason }); else usable.push(view)
  }
  let promoted = null
  if (usable.length > 1) {
    // Statistics only break a clear difference: a later helper with enough runs and a much lower failure rate moves up one place.
    const first = failureRate(usable[0], kind, minSample, now)
    for (let i = 1; i < usable.length && first !== null; i++) {
      const rate = failureRate(usable[i], kind, minSample, now)
      if (rate !== null && first - rate >= margin) {
        const [view] = usable.splice(i, 1)
        usable.unshift(view)
        promoted = view.descriptor.id
        break
      }
    }
  }
  const order = usable.map(view => view.descriptor.id)
  return { order, chosen: order[0] ?? null, skipped, promoted }
}

/** The project of a task: explicit value, else the single project of the attached memory, else ask (never guess). */
export function resolveProject({ explicit, refProjects = [], askWhenUnknown = false, fallback = 'tech' }) {
  if (explicit !== undefined) return PROJECTS.includes(explicit) ? { project: explicit } : { error: 'bad-project' }
  const projects = [...new Set(refProjects)].filter(project => PROJECTS.includes(project))
  if (projects.length === 1) return { project: projects[0] }
  if (projects.length > 1) return { needsProject: true, candidates: projects }
  return askWhenUnknown ? { needsProject: true, candidates: [...PROJECTS] } : { project: fallback }
}

/** Safe handover target: same checks as the first choice, plus never the helper that already ran with unknown outcome. */
export function backupFor({ failed, tried = [], ...input }) {
  return routeTask({ ...input, exclude: [...new Set([...(input.exclude ?? []), failed, ...tried])] })
}
