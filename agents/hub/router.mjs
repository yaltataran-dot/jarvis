// 5.4 — routing by code. Pure functions: no I/O, no clock, no state. The hub passes in the registry views
// (registry.mjs projectHelper output) and gets back an ordered list of helpers with a coded reason for every skip.
// The model never chooses an executor; this module only reorders helpers the configuration already allows.

import { costClass, hasRequiredTools, rankHelpers, scoreHelper } from './scoring.mjs'

export { failureRate, STATS_MAX_AGE_MS } from './scoring.mjs'

export const WRITE_KINDS = Object.freeze(['code', 'fix', 'test'])
export const SIMPLE_KINDS = Object.freeze(['analyze', 'docs', 'text', 'research'])
export const PROJECTS = Object.freeze(['tech', 'helpers', 'jarvis', 'yug-transfer'])
export const SKIP = Object.freeze({
  notAuto: 'not-auto', noCategory: 'no-category', unavailable: 'unavailable', hold: 'hold', limit: 'limit',
  reserve: 'reserve', notSandboxed: 'not-sandboxed', excluded: 'excluded', unknownHelper: 'unknown-helper', noRights: 'no-rights', tools: 'tools',
})
const BAD_STATUS = new Set(['down', 'unknown', 'unavailable', 'unauthorized', 'offline', 'waiting', 'limited'])

/** Day-limit figure that applies to this kind for this helper, or null when the hub does not count it. */
function remainingFor(view, kind) {
  const unit = kind === 'images' ? 'images' : kind === 'text' && view.descriptor.id === 'gpt' ? 'text-tasks' : 'code-attempts'
  const found = view.limits?.daily?.find(limit => limit.unit === unit)
  return found ? found.remaining : null
}

/** Why this helper cannot take the task now, or null when it can. */
export function skipReason(view, { kind, critical = false, priority = 1, reserve = 0, exclude = [], needTools, canReadProject = () => true }) {
  const { descriptor } = view
  if (exclude.includes(descriptor.id)) return SKIP.excluded
  if (!canReadProject(descriptor.id)) return SKIP.noRights
  if (descriptor.execution.mode !== 'auto') return SKIP.notAuto
  if (!descriptor.categories.includes(kind)) return SKIP.noCategory
  if (!hasRequiredTools(descriptor, needTools)) return SKIP.tools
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

/**
 * @param {object} input
 * @param {string} input.kind        task kind (a registry category)
 * @param {string[]} input.baseOrder helpers the configuration allows for this kind, in preference order
 * @param {object[]} input.views     registry views (projectHelper output with descriptor.id)
 * @returns {{order: string[], chosen: string|null, skipped: {id: string, reason: string}[], promoted: string|null, reasons: {id: string, reason: string}[]}}
 */
export function routeTask({ kind, baseOrder, views, critical = false, priority = 1, reserve = 0, preserveReserve = false, exclude = [], canReadProject, needTools, preferCheap, minSample = 5, margin = 0.3, now }) {
  const byId = new Map(views.map(view => [view.descriptor.id, view]))
  const skipped = []
  const usable = []
  for (const id of baseOrder) {
    const view = byId.get(id)
    if (!view) { skipped.push({ id, reason: SKIP.unknownHelper }); continue }
    const reason = skipReason(view, { kind, critical: critical && !preserveReserve, priority, reserve, exclude, canReadProject, needTools })
    if (reason) skipped.push({ id, reason }); else usable.push(view)
  }
  const { order, reasons } = rankHelpers(usable, { kind, critical, priority, preferCheap, minSample, margin, now })
  const promoted = reasons[0]?.id ?? null
  reasons.push(...skipped.filter(({ reason }) => reason === SKIP.tools))
  return { order, chosen: order[0] ?? null, skipped, promoted, reasons }
}

/** The project of a task: explicit value, else the single project of the attached memory, else ask (never guess). */
export function resolveProject({ explicit, refProjects = [], askWhenUnknown = false, fallback = 'tech' }) {
  if (explicit !== undefined) return PROJECTS.includes(explicit) ? { project: explicit } : { error: 'bad-project' }
  const projects = [...new Set(refProjects)].filter(project => PROJECTS.includes(project))
  if (projects.length === 1) return { project: projects[0] }
  if (projects.length > 1) return { needsProject: true, candidates: projects }
  return askWhenUnknown ? { needsProject: true, candidates: [...PROJECTS] } : { project: fallback }
}

// Find the first-attempt preference independently of temporary provider state.
export function preferredCriticalHelper(input) {
  const views = input.views.filter(view => costClass(view.descriptor) !== 'free')
    .map(view => ({ ...view, hold: null, status: 'ready', limits: null }))
  return routeTask({ ...input, views }).chosen
}

export function canBackUp(candidate, failed, { kind, critical, allowLocalFallback, now }) {
  if (!critical || allowLocalFallback === true) return true
  if (costClass(candidate.descriptor) === 'free') return false
  const quality = failed && scoreHelper(failed, { kind, now }).quality
  const backupQuality = scoreHelper(candidate, { kind, now }).quality
  return quality == null || (backupQuality !== null && backupQuality >= quality)
}

export function backupFor({ failed, tried = [], ...input }) {
  const failedView = input.views.find(view => view.descriptor.id === failed)
  const exclude = [...new Set([...(input.exclude ?? []), failed, ...tried])]
  const unsafe = new Set(input.views.filter(view => !canBackUp(view, failedView, input)).map(view => view.descriptor.id))
  return routeTask({ ...input, preserveReserve: input.preserveReserve || input.priority === 0,
    baseOrder: input.baseOrder.filter(id => !unsafe.has(id) || exclude.includes(id)), exclude,
  })
}
