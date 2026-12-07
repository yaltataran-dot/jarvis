import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export async function withConnectorRpc({ binary, env, cwd, lockFd }, work) {
  const stdio = ['pipe', 'pipe', 'ignore']
  if (lockFd !== undefined) stdio.push(lockFd)
  const child = spawn(binary, ['app-server', '--listen', 'stdio://'], { cwd, env, stdio })
  const pending = new Map()
  let sequence = 0
  let stopped = false
  const stop = () => {
    stopped = true
    for (const { reject } of pending.values()) reject(new Error('Соединение с каталогом инструментов закрыто.'))
  }
  child.on('error', stop)
  child.on('exit', stop)
  child.stdin.on('error', stop)
  const lines = createInterface({ input: child.stdout })
  lines.on('close', stop)
  const send = value => child.stdin.write(JSON.stringify(value) + '\n')
  lines.on('line', line => {
    let reply
    try { reply = JSON.parse(line) } catch { stop(); return }
    if (reply.method && reply.id != null) {
      send({ id: reply.id, error: { code: -32000, message: 'Interactive approval required' } })
      return
    }
    const entry = pending.get(reply.id)
    if (!entry || reply.method) return
    if (reply.error) entry.reject(Object.assign(new Error('Инструмент отклонил запрос или требует дополнительного разрешения.'),
      { rpcCode: typeof reply.error.code === 'number' ? reply.error.code : null }))
    else entry.resolve(reply.result)
  })
  async function rpc(method, params, timeout = 20_000) {
    if (stopped) throw new Error('Соединение с каталогом инструментов закрыто.')
    const id = ++sequence
    let timer
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        timer = setTimeout(() => reject(Object.assign(new Error('Истёк срок ожидания ответа инструмента.'), { code: 'RPC_TIMEOUT' })), timeout)
        send({ id, method, params })
      })
    } finally {
      clearTimeout(timer)
      pending.delete(id)
    }
  }
  try {
    await rpc('initialize', { clientInfo: { name: 'jarvis', version: '1.0.0' }, capabilities: { experimentalApi: true } })
    send({ method: 'initialized' })
    const { thread } = await rpc('thread/start', { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' })
    if (!thread?.id) throw new Error('Не удалось открыть сессию инструментов.')
    return await work(rpc, thread.id)
  } finally {
    lines.close()
    child.stdin.destroy()
    child.kill('SIGKILL')
  }
}

export async function listConnectorTools(rpc, threadId, serverName, observe = () => {}) {
  const tools = []
  const cursors = new Set()
  let cursor
  do {
    const page = await rpc('mcpServerStatus/list', { threadId, serverName, detail: 'toolsAndAuthOnly', cursor })
    for (const server of page.data ?? []) {
      observe({ server: server.name, runtime: server.runtimeStatus ?? null, auth: server.authStatus,
        count: Object.keys(server.tools ?? {}).length, toolsError: Boolean(server.toolsError) })
      if (server.toolsError || ![null, undefined, 'connected'].includes(server.runtimeStatus)) continue
      // Codex exposes a nullable runtime status for entries outside its published thread-runtime snapshot.
      // Only codex_apps can additionally be checked against the live connector accessibility below.
      if (server.runtimeStatus !== 'connected' && server.name !== 'codex_apps') continue
      for (const [key, spec] of Object.entries(server.tools ?? {})) {
        const name = spec.name ?? key
        if (!/^[\w.-]{1,160}$/.test(server.name) || !/^[\w.-]{1,240}$/.test(name)) continue
        tools.push({ server: server.name, name, auth: server.authStatus, description: spec.description ?? '',
          schema: spec.inputSchema, annotations: spec.annotations, runtime: server.runtimeStatus ?? null,
          registryKey: key, connectorId: spec._meta?.connector_id ?? spec._meta?.connectorId })
      }
    }
    cursor = page.nextCursor
    if (cursor && (cursors.has(cursor) || cursors.size >= 100)) throw new Error('Некорректная пагинация каталога.')
    cursors.add(cursor)
  } while (cursor)
  return tools
}

/** The sent message's MIME structure, when Gmail returned it (response field «payload»): for checking the files. */
export function connectorPayload(result, expectedId) {
  if (!result || result.isError) return null
  const candidates = [result.structuredContent]
  for (const block of result.content ?? []) {
    if (block?.type !== 'text') continue
    try { candidates.push(JSON.parse(block.text)) } catch {}
  }
  for (const candidate of candidates) {
    const value = candidate?.data ?? candidate?.result ?? candidate
    if (expectedId !== undefined && value?.id !== expectedId) continue
    if (value?.payload && typeof value.payload === 'object') return value.payload
  }
  return null
}

export function connectorReceipt(result) {
  if (!result || result.isError) return null
  const candidates = [result.structuredContent]
  for (const block of result.content ?? []) {
    if (block?.type !== 'text') continue
    try { candidates.push(JSON.parse(block.text)) } catch {}
  }
  for (const candidate of candidates) {
    const value = candidate?.data ?? candidate?.result ?? candidate
    if (typeof value?.id === 'string' && /^[\w-]{8,200}$/.test(value.id)
        && Array.isArray(value.label_ids ?? value.labelIds) && (value.label_ids ?? value.labelIds).includes('SENT'))
      return value.id
  }
  return null
}
