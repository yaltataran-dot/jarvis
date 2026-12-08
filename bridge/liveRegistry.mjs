const DEFAULT_INTERVAL_MS = 60_000
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/

export function registryInterval(value) {
  const ms = Number(value)
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 2_147_483_647 ? ms : DEFAULT_INTERVAL_MS
}

function agentsFrom(response) {
  if (!response?.ok || !Array.isArray(response.body?.agents)) return []
  return response.body.agents.filter(agent => typeof agent?.id === 'string' && ID.test(agent.id)).map(agent => ({
    id: agent.id,
    title: typeof agent.title === 'string' ? agent.title.slice(0, 100) : agent.id,
    role: agent.role === 'primary' ? 'primary' : 'executor',
    capabilities: Array.isArray(agent.capabilities)
      ? agent.capabilities.filter(value => typeof value === 'string').slice(0, 24).map(value => value.slice(0, 64))
      : [],
    status: ID.test(agent.status ?? '') ? agent.status : 'unknown',
    delegation: Array.isArray(agent.delegation) ? agent.delegation.filter(value => typeof value === 'string' && ID.test(value)) : [],
    routable: agent.routable === true && ['ready', 'busy'].includes(agent.status),
    busy: agent.busy === true,
    underCap: agent.underCap === true,
    authenticated: typeof agent.detail?.loggedIn === 'boolean' ? agent.detail.loggedIn : null,
    ...(Number.isSafeInteger(agent.tasksCap) ? { tasksCap: agent.tasksCap, tasksToday: agent.tasksToday } : {}),
    ...(Number.isSafeInteger(agent.dailyCap) ? { imagesCap: agent.dailyCap, imagesToday: agent.imagesToday } : {}),
    queued: Number.isSafeInteger(agent.queued) ? agent.queued : 0,
    // What the hub can prove about it (owner TZ 07.12.2026, §7); an older hub without it is «not checked».
    verdict: typeof agent.verdict === 'string' && ID.test(agent.verdict) ? agent.verdict : 'unverified',
    verdictText: typeof agent.verdictText === 'string' ? agent.verdictText.slice(0, 240) : 'статус не проверен',
    lastRun: agent.lastRun && typeof agent.lastRun.at === 'string'
      ? { at: agent.lastRun.at.slice(0, 30), ok: agent.lastRun.ok === true, jobId: typeof agent.lastRun.jobId === 'string' ? agent.lastRun.jobId.slice(0, 40) : null }
      : null,
  }))
}

export function createLiveRegistry({ loadAgents, loadDelegated, loadMcp, intervalMs = DEFAULT_INTERVAL_MS }) {
  let agents = []
  let delegated = { byApp: [], jobs: [] }
  let delegatedInFlight
  let mcp = Object.fromEntries(Object.entries(loadMcp() ?? {}).filter(([name]) => validExternalName(name)))
  let refreshInFlight
  const sessions = new Set()

  function refresh() {
    if (refreshInFlight) return refreshInFlight
    const next = loadMcp()
    if (next) mcp = Object.fromEntries(Object.entries(next).filter(([name]) => validExternalName(name)))
    refreshInFlight = Promise.resolve().then(loadAgents).then(agentsFrom).catch(() => []).then(value => {
      agents = value
    }).finally(() => { refreshInFlight = undefined })
    return refreshInFlight
  }

  function refreshDelegated() {
    if (!loadDelegated) return Promise.resolve()
    if (!delegatedInFlight) delegatedInFlight = Promise.resolve().then(loadDelegated).then(response => {
      delegated = response?.ok ? response.body : { byApp: [], jobs: [], unavailable: true }
    }).catch(() => { delegated = { byApp: [], jobs: [], unavailable: true } })
      .finally(() => { delegatedInFlight = undefined })
    return delegatedInFlight
  }

  function tick() {
    void refresh()
    void refreshDelegated()
    for (const session of sessions) void session.refresh()
  }

  const timer = setInterval(tick, intervalMs)
  timer.unref()
  tick()

  return {
    refresh,
    snapshot: () => agents,
    refreshDelegated,
    delegated: () => delegated,
    configured: () => mcp,
    attach({ query, local, initial, allowed, onUpdate, log }) {
      const session = createSessionRegistry({ query, local, initial, configured: () => mcp, allowed, onUpdate, log })
      sessions.add(session)
      return {
        refresh: session.refresh,
        snapshot: session.snapshot,
        close() { sessions.delete(session); session.close() },
      }
    },
    close() { clearInterval(timer); for (const session of sessions) session.close(); sessions.clear() },
  }
}

function validExternalName(name) {
  // The built-in MCP namespaces have their own permissions and can only be supplied by the bridge.
  return ID.test(name) && !name.includes('__') && !/^jarvis(?:_|$)/.test(name)
}

function createSessionRegistry({ query, local, initial, configured, allowed, onUpdate, log }) {
  let lastConfig = JSON.stringify(initial)
  let servers = []
  let fingerprint
  let pending
  let closed = false
  let lastRetry = 0

  const readStatus = () => query.mcpServerStatus()
  async function sync() {
    const next = configured()
    const config = JSON.stringify(next)
    if (config !== lastConfig) {
      const result = await query.setMcpServers({ ...next, ...local })
      lastConfig = config
      if (Object.keys(result.errors ?? {}).length) log('one or more configured MCP servers failed to connect')
    }
    if (closed) return
    let current = await readStatus()
    // Auth and administrative disables are left to their owners. Retry transient failures through the SDK.
    if (!closed && Date.now() >= lastRetry && typeof query.reconnectMcpServer === 'function') {
      const failed = current.filter(server => server.status === 'failed' && Object.hasOwn(next, server.name))
      if (failed.length) {
        lastRetry = Date.now() + DEFAULT_INTERVAL_MS
        for (const server of failed) {
          if (closed) return
          try { await query.reconnectMcpServer(server.name) } catch { /* reported by the next status read */ }
        }
        if (closed) return
        current = await readStatus()
      }
    }
    if (closed) return
    publish(current.filter(server => typeof server?.name === 'string' && ID.test(server.name)).sort((a, b) => a.name.localeCompare(b.name)).map(server => ({
      name: server.name,
      status: server.status,
      tools: server.status === 'connected' && Array.isArray(server.tools) ? server.tools
        .map(tool => tool?.name)
        .filter(name => typeof name === 'string' && ID.test(name) && allowed(`mcp__${server.name}__${name}`))
        .sort() : [],
    })))
  }

  function publish(value) {
    servers = value
    const key = JSON.stringify(servers)
    if (key !== fingerprint) {
      fingerprint = key
      onUpdate(servers)
    }
  }

  return {
    snapshot: () => servers,
    refresh() {
      if (closed || typeof query.mcpServerStatus !== 'function') return Promise.resolve()
      if (!pending) pending = sync().catch(() => {
        if (!closed) {
          publish([])
          log('MCP inventory refresh failed')
        }
      }).finally(() => { pending = undefined })
      return pending
    },
    close() { closed = true },
  }
}
