/** Trusted adapters register here. Capabilities describe an adapter; delegation declares the job contracts it implements. */
import { claude } from './claude.mjs'
import { codex } from './codex.mjs'
import { gpt } from './gpt.mjs'

export const AGENTS = []
export function registerAgent(agent) {
  if (!agent?.id || typeof agent.status !== 'function' || byId(agent.id))
    throw new Error('Invalid or duplicate agent adapter')
  AGENTS.push(agent)
}
export function unregisterAgent(id) {
  const index = AGENTS.findIndex(agent => agent.id === id)
  if (index >= 0) AGENTS.splice(index, 1)
}
export const byId = (id) => AGENTS.find((a) => a.id === id) ?? null

for (const agent of [claude, codex, gpt]) registerAgent(agent)
