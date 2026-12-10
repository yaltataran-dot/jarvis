import { statusOf } from './agentState.mjs'

export const DAY_TIMEZONE = 'Europe/Moscow'
export const codeTimezone = id => id === 'codex' ? 'UTC' : DAY_TIMEZONE
export const SIMPLE_CATEGORIES = Object.freeze(['analyze', 'docs', 'text', 'research'])
export const DAILY_UNIT = Object.freeze({ code: 'code-attempts', images: 'images', text: 'text-tasks' })
const connections = ['cli', 'webhook', 'local-http', 'external-client', 'observe']
const categoriesAllowed = [...SIMPLE_CATEGORIES, 'images', 'code', 'fix', 'test', 'review', 'diagnose', 'private-read', 'workflow-tool']
const toolsAllowed = ['image-generation', 'web-search', 'connectors', 'research.public']
const securityAllowed = ['sandboxed', 'connector-policy', 'hub-observe-only', 'owner-message', 'region-blocked',
  'simple-read', 'document-output', 'explicit-selection', 'public-only']
const units = ['tasks', ...Object.values(DAILY_UNIT)]
const timezones = [DAY_TIMEZONE, 'UTC']
const labels = ['Claude', 'Codex (ChatGPT Plus)', 'GPT (ChatGPT Plus)', 'ChatGPT', 'Antigravity', 'Dot']
const modes = ['auto', 'manual', 'observe']
const statuses = ['ready', 'busy', 'unknown', 'down', 'unavailable', 'unauthorized', 'limited', 'waiting', 'offline']
const holds = ['limit', 'unauthorized', 'ineligible', 'down']
export const isRegistryCode = value => typeof value === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value)
  && !Object.hasOwn(Object.prototype, value)
const exact = (object, keys) => object && typeof object === 'object' && !Array.isArray(object)
  && Reflect.ownKeys(object).length === keys.length
  && keys.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(object, key) ?? {}, 'value'))
export function looksSecret(value) {
  return /(?:^|[^A-Za-z0-9])(?:sk-|ghp_|xox|AKIA|eyJ)/.test(value)
    || (value.match(/[A-Za-z0-9_-]{16,}/g) ?? []).some(run =>
      [/[a-z]/, /[A-Z]/, /[0-9]/, /[_-]/].filter(pattern => pattern.test(run)).length > 1)
}
export const isLocalModelId = value => typeof value === 'string' && /^[a-z][a-z0-9.:-]{0,31}$/.test(value)
  && !Object.hasOwn(Object.prototype, value) && !/[a-z0-9]{16,}/.test(value) && !looksSecret(value)
const isDescriptorCode = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(value)
  && !Object.hasOwn(Object.prototype, value) && !looksSecret(value)
export const isRegistryLabel = value => labels.includes(value)
export const isRegistryCategory = value => categoriesAllowed.includes(value)
const codes = (value, allowed) => Array.isArray(value) && [...value].every(code => allowed.includes(code))
  && new Set(value).size === value.length

export function validateDescriptor(descriptor, id) {
  function requireField(condition, field) {
    if (!condition) throw new Error(`Invalid registry descriptor for ${isDescriptorCode(id) ? id : 'adapter'}: ${field}`)
  }
  requireField(exact(descriptor, ['id', 'label', 'connection', 'categories', 'execution', 'tools', 'security', 'limits', 'slot']), 'fields')
  const { label, connection, categories, execution, tools, security, limits, slot } = descriptor
  requireField(exact(connection, ['type']) && connections.includes(connection.type), 'connection')
  const local = connection.type === 'local-http'
  requireField(isDescriptorCode(descriptor.id) && (!local || isLocalModelId(descriptor.id))
    && (id === undefined || descriptor.id === id), 'id')
  requireField(local ? label === 'local-model ' + descriptor.id : isRegistryLabel(label) || label === descriptor.id, 'label')
  requireField(codes(categories, categoriesAllowed), 'categories')
  requireField(exact(execution, ['mode']) && modes.includes(execution.mode), 'execution')
  requireField(codes(tools, toolsAllowed), 'tools')
  requireField(codes(security, securityAllowed), 'security')
  requireField(exact(limits, ['unit', 'perDay', 'timezone']) && units.includes(limits.unit) &&
    (limits.perDay === null || (Number.isSafeInteger(limits.perDay) && limits.perDay >= 0)), 'limits')
  requireField(timezones.includes(limits.timezone), 'limits.timezone')
  requireField(slot === null ? execution.mode !== 'auto'
    : isDescriptorCode(slot) && (slot === descriptor.id || ['codex', 'ollama'].includes(slot)), 'slot')
  return {
    id: descriptor.id, label, connection: { type: connection.type }, categories: [...categories],
    execution: { mode: execution.mode }, tools: [...tools], security: [...security],
    limits: { unit: limits.unit, perDay: limits.perDay, timezone: limits.timezone }, slot,
  }
}

export function projectLimits(descriptor, counters) {
  const daily = counters.map(({ unit, perDay, used, timezone }) => ({
    unit, perDay, used, timezone, remaining: Math.max(0, perDay - used),
  }))
  const limitedCategories = descriptor.categories.filter(category => daily.some(limit => limit.remaining === 0 &&
    (limit.unit === DAILY_UNIT.images ? category === 'images'
      : limit.unit === DAILY_UNIT.text ? category === 'text'
      : limit.unit === DAILY_UNIT.code ? category !== 'images' : limit.unit === descriptor.limits.unit)))
  return { daily, limitedCategories, subscriptionRemaining: null }
}

export function projectHelper({ descriptor, role, reported, storedHold, load, counters = [], stats, statsAvailable = true,
  now = Date.now(), holdExpired = (hold, at) => Date.parse(hold.until) <= at }) {
  const hold = holds.includes(storedHold?.kind) && !holdExpired(storedHold, now)
    ? { kind: storedHold.kind, until: Number.isFinite(Date.parse(storedHold.until)) ? new Date(storedHold.until).toISOString() : null }
    : null
  const limits = projectLimits(descriptor, counters)
  const observed = statusOf({ role }, reported, { hold, busy: load.slotBusy || load.activeJobs > 0 || load.leases > 0 })
  const status = hold ? observed
    : descriptor.security.includes('region-blocked') ? 'unavailable'
    : descriptor.execution.mode === 'manual' ? 'waiting'
    : limits.limitedCategories.length > 0 && limits.limitedCategories.length === descriptor.categories.length && ['ready', 'busy'].includes(observed) ? 'limited'
    : statuses.includes(observed) ? observed : 'unknown'
  return {
    descriptor: validateDescriptor(descriptor), status, hold, load: { ...load },
    limits,
    stats: statsAvailable ? { available: true, categories: stats?.categories ?? {}, lastSuccess: stats?.lastSuccess ?? null, lastFailure: stats?.lastFailure ?? null } : { available: false },
    recentErrors: statsAvailable ? stats?.recentErrors ?? [] : [],
  }
}
