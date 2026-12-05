import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

export const WRITE_EFFECTS = ['create', 'edit', 'send', 'delete']
const NAME = /^[\w.-]{1,240}$/

export function readGrants(path = process.env.JARVIS_CONNECTOR_GRANTS || new URL('../connector-grants.json', import.meta.url)) {
  try {
    const rules = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(rules)) return []
    return rules.filter(rule => rule && typeof rule.tool === 'string' && NAME.test(rule.tool) && Boolean(rule.connector) !== Boolean(rule.server)
      && NAME.test(rule.connector ?? rule.server) && WRITE_EFFECTS.includes(rule.effect)
      && Array.isArray(rule.receipt) && rule.receipt.length && rule.receipt.every(key => typeof key === 'string' && NAME.test(key))
      && (rule.denyArgs === undefined || (Array.isArray(rule.denyArgs) && rule.denyArgs.every(key => typeof key === 'string' && NAME.test(key)))))
  } catch {
    return []
  }
}

export function classifyTool(tool, { entry, app, grants, metrikaRead }) {
  const grant = grants.find(rule => rule.connector
    ? rule.connector === entry?.connector_id && rule.tool === entry.tool_name?.replace(/^_+/, '')
    : !entry && tool.server !== 'codex_apps' && rule.server === tool.server && rule.tool === tool.name)
  const read = tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true
  const effect = grant?.effect ?? (read || metrikaRead ? 'read' : 'unknown')
  const accessible = tool.auth !== 'notLoggedIn'
    && (entry ? Boolean(app?.isAccessible && app.isEnabled !== false)
      : tool.server !== 'codex_apps' && tool.auth !== 'unknown')
  const permission = !accessible ? 'unavailable'
    : grant ? 'confirmation-required' : effect === 'read' ? 'allowed' : 'denied'
  const policy = grant ? createHash('sha256').update(JSON.stringify([grant, tool.server, tool.name, tool.schema])).digest('hex') : undefined
  return { ...tool, effect, permission, grant, policy, app: app?.name ?? tool.server }
}

export function writeReceipt(result, rule) {
  if (!result || result.isError) return null
  const candidates = [result.structuredContent]
  for (const block of result.content ?? []) {
    if (block?.type !== 'text') continue
    try { candidates.push(JSON.parse(block.text)) } catch {}
  }
  for (const candidate of candidates) {
    for (const value of [candidate, candidate?.data, candidate?.result]) {
      if (!value || value.error || value.success === false || value.ok === false) continue
      for (const path of rule.receipt) {
        const receipt = path.split('.').reduce((object, key) => object && Object.hasOwn(object, key) ? object[key] : undefined, value)
        if (typeof receipt === 'string' && /^[\w.:/%?=&-]{4,500}$/.test(receipt)) return receipt
      }
    }
  }
  return null
}
