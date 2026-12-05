import { setTimeout as sleep } from 'node:timers/promises'

const ERROR_METHOD_NOT_FOUND = -32601
const APP_DIRECTORY_TIMEOUT = 100_000

function failure(error) {
  return { code: error.rpcCode ?? null, kind: error.code ?? 'rpc-failed' }
}

export async function readInstalledApps(rpc, threadId, observe = () => {}) {
  for (const forceRefresh of [false, true]) {
    try {
      const response = await rpc('app/installed', { threadId, forceRefresh }, 18_000)
      if (!Array.isArray(response?.apps)) throw new Error('Invalid installed app snapshot')
      observe({ source: 'app/installed', forceRefresh, count: response.apps.length })
      if (response.apps.length) {
        return new Map(response.apps.filter(app => typeof app.id === 'string').map(app => [app.id, {
          name: app.runtimeName, isEnabled: app.enabled === true, isAccessible: app.callable === true && app.enabled === true,
        }]))
      }
    } catch (error) {
      observe({ source: 'app/installed', forceRefresh, ...failure(error) })
      // A provider denial is authoritative. Compatibility fallback is for a missing API or transport/timeout.
      if (error.rpcCode != null && error.rpcCode !== ERROR_METHOD_NOT_FOUND) return new Map()
      break
    }
  }

  const apps = new Map()
  const cursors = new Set()
  const until = Date.now() + APP_DIRECTORY_TIMEOUT
  let cursor
  try {
    do {
      const remaining = until - Date.now()
      if (remaining <= 0) throw Object.assign(new Error('Directory deadline exceeded'), { code: 'RPC_TIMEOUT' })
      const response = await rpc('app/list', { threadId, cursor, forceRefetch: false }, remaining)
      if (!Array.isArray(response?.data)) throw new Error('Invalid app directory')
      for (const app of response.data) if (typeof app.id === 'string') apps.set(app.id, app)
      cursor = response.nextCursor
      if (cursor && (cursors.has(cursor) || cursors.size >= 100)) throw new Error('Invalid app directory pagination')
      cursors.add(cursor)
    } while (cursor)
    observe({ source: 'app/list', count: apps.size })
    return apps
  } catch (error) {
    observe({ source: 'app/list', ...failure(error) })
    return new Map()
  }
}

export async function waitForConnectorTools(list, observe, { wait = sleep, max = 5 } = {}) {
  let snapshot
  for (let attempt = 0; attempt < max; attempt++) {
    const servers = []
    const tools = await list(row => servers.push(row))
    snapshot = { tools, servers }
    observe(snapshot, attempt + 1)
    if (!servers.some(row => ['starting', 'notStarted'].includes(row.runtime))) return snapshot
    if (attempt + 1 < max) await wait(Math.min(500 * 2 ** attempt, 3000))
  }
  return snapshot
}

export function profileAllows(config, tool, entry) {
  if (!config || typeof config !== 'object') return false
  const apps = config.apps ?? {}
  const defaults = apps._default ?? {}
  const app = apps[entry.connector_id] ?? {}
  if (defaults.enabled === false || app.enabled === false) return false
  const bare = entry.tool_name?.replace(/^_+/, '')
  const names = [...new Set([bare, entry.tool_name, entry.tool?.name, tool.name, tool.registryKey].filter(Boolean))]
  const overrides = names.map(name => app.tools?.[name]).filter(Boolean)
  if (overrides.some(rule => rule.enabled === false)) return false
  if (app.default_tools_enabled === false && !overrides.some(rule => rule.enabled === true)) return false
  if (tool.annotations?.destructiveHint === true && (defaults.destructive_enabled === false || app.destructive_enabled === false)) return false
  if (tool.annotations?.openWorldHint === true && (defaults.open_world_enabled === false || app.open_world_enabled === false)) return false
  const external = tool.effect !== 'read'
  const modes = [defaults.default_tools_approval_mode, app.default_tools_approval_mode,
    ...Object.values(app.links ?? {}).map(link => link?.default_tools_approval_mode),
    ...overrides.map(rule => rule.approval_mode)]
  return !modes.some(mode => mode === 'prompt' || (external && mode === 'writes'))
}
