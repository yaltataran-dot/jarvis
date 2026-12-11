// Routing scores use registry aggregates and a caller-supplied time.
export const STATS_MAX_AGE_MS = 30 * 24 * 3600 * 1000
export const COST_CLASSES = Object.freeze(['free', 'quota', 'paid'])
const SCORED_OUTCOMES = new Set(['success', 'failure', 'limit', 'auth', 'unavailable', 'timeout'])
const ACTIVITY_KEYS = ['lastSuccess', 'lastFailure']
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000

export function costClass(descriptor) {
  if (descriptor.connection?.type === 'local-http' || descriptor.id === 'qwen') return 'free'
  return COST_CLASSES.includes(descriptor.cost) ? descriptor.cost : 'quota'
}

function toolsOf(descriptor) {
  // Existing registry descriptors advertise tool capabilities as "tools".
  return descriptor.capabilities ?? descriptor.tools ?? []
}

export function hasRequiredTools(descriptor, needTools) {
  if (!needTools) return true
  const tools = toolsOf(descriptor)
  if (needTools === true) return tools.length > 0
  return (Array.isArray(needTools) ? needTools : [needTools]).every(tool => tools.includes(tool))
}

// No timestamps at all keeps the 5.4 behavior (a fresh record without activity data); a timestamp that is present must be valid,
// not in the future and recent, otherwise the figures are ignored.
function isFresh(activity, now) {
  const present = ACTIVITY_KEYS.filter(key => activity && Object.hasOwn(activity, key) && activity[key] !== null && activity[key] !== undefined)
  if (!present.length) return true
  return present.some(key => {
    if (typeof activity[key] !== 'string') return false
    const time = Date.parse(activity[key])
    return time >= now - STATS_MAX_AGE_MS && time <= now + MAX_CLOCK_SKEW_MS
  })
}

function validCount(count) {
  return Number.isSafeInteger(count) && count >= 0
}

function totals(view, kind, now) {
  const sums = { count: 0, successes: 0, timedCount: 0, totalDurationMs: 0 }
  const categories = view.stats?.categories ?? {}
  // An omitted kind pools categories for the helper-level overview.
  for (const [category, outcomes] of Object.entries(categories)) {
    if (kind !== undefined && category !== kind) continue
    if (!outcomes || typeof outcomes !== 'object' || Array.isArray(outcomes)) continue
    const activity = ACTIVITY_KEYS.some(key => Object.hasOwn(outcomes, key)) ? outcomes : view.stats
    if (!isFresh(activity, now)) continue
    for (const [outcome, entry] of Object.entries(outcomes)) {
      if (!SCORED_OUTCOMES.has(outcome) || !validCount(entry?.count)) continue
      sums.count += entry.count
      if (outcome !== 'success') continue
      sums.successes += entry.count
      const { timedCount, totalDurationMs } = entry
      if (!validCount(timedCount) || timedCount === 0 || timedCount > entry.count ||
          !Number.isFinite(totalDurationMs) || totalDurationMs < 0 ||
          !Number.isFinite(sums.totalDurationMs + totalDurationMs)) continue
      sums.timedCount += timedCount
      sums.totalDurationMs += totalDurationMs
    }
  }
  return sums
}

// Overview samples come from retained, visible jobs. Registry counters pool all projects.
export function visibleHelperStats(jobs, now) {
  const stats = new Map()
  for (const job of jobs) {
    const attempts = job.type === 'code' ? job.tried ?? []
      : (job.items ?? []).map(item => ({ agent: job.doneBy ?? job.agent, result: item.status,
        at: job.finishedAt, seconds: item.seconds }))
    for (const { agent, result, at, seconds } of attempts) {
      if (typeof agent !== 'string' || typeof at !== 'string' || !isFresh({ lastSuccess: at }, now)) continue
      const outcome = result === 'done' ? 'success'
        : ['failed', 'failure', 'error', 'postprocess'].includes(result) ? 'failure'
        : result === 'unauthorized' ? 'auth'
        : ['down', 'ineligible', 'transport'].includes(result) ? 'unavailable' : result
      if (!SCORED_OUTCOMES.has(outcome)) continue
      if (!stats.has(agent)) stats.set(agent, { categories: { visible: Object.create(null) } })
      const outcomes = stats.get(agent).categories.visible
      const entry = outcomes[outcome] ??= { count: 0, timedCount: 0, totalDurationMs: 0 }
      entry.count++
      if (outcome === 'success' && typeof seconds === 'number' && Number.isFinite(seconds * 1000) && seconds >= 0) {
        entry.timedCount++
        entry.totalDurationMs += seconds * 1000
      }
    }
  }
  return stats
}

export function failureRate(view, kind, minSample = 5, now) {
  const { count, successes } = totals(view, kind, now)
  return count && count >= minSample ? (count - successes) / count : null
}

export function scoreHelper(view, { kind, now, minSample = 5 } = {}) {
  const { count, successes, timedCount, totalDurationMs } = totals(view, kind, now)
  return {
    quality: count && count >= minSample ? successes / count : null,
    speedMs: timedCount > 0 ? totalDurationMs / timedCount : null,
    cost: costClass(view.descriptor),
    needsTools: toolsOf(view.descriptor).length > 0,
  }
}

// Compare only the first two eligible helpers. At most one adjacent swap is
// allowed, and all other candidates retain their configured relative order.
// Background cost preference wins first, then quality, then speed. Tool
// eligibility is decided by skipReason before ranking.
export function rankHelpers(usableViews, { kind, critical = false, priority = 1,
  preferCheap = priority === 0, minSample = 5, margin = 0.3, now } = {}) {
  const order = usableViews.map(view => view.descriptor.id)
  const reasons = []
  if (order.length < 2 || minSample === Infinity) return { order, reasons }
  const [first, next] = usableViews.slice(0, 2).map(view => scoreHelper(view, { kind, now, minSample }))
  const costDifference = COST_CLASSES.indexOf(next.cost) - COST_CLASSES.indexOf(first.cost)
  const comparable = first.quality !== null && next.quality !== null
  const qualityGain = comparable ? next.quality - first.quality : null
  if (costDifference > 0 || (critical && (!comparable || qualityGain < 0 || next.cost === 'free')))
    return { order, reasons }

  let reason
  if (preferCheap && !critical && costDifference < 0) reason = 'cost'
  else if (comparable && qualityGain + Number.EPSILON >= margin) reason = 'quality'
  else if (comparable && first.speedMs !== null && next.speedMs !== null && first.speedMs > 3 * next.speedMs)
    reason = 'speed'
  if (reason) {
    order.splice(0, 2, order[1], order[0])
    reasons.push({ id: order[0], reason })
  }
  return { order, reasons }
}
