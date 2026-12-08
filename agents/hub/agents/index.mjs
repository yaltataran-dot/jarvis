/** Trusted adapters register here. Capabilities describe an adapter; delegation declares the job contracts it implements. */
import { claude } from './claude.mjs'
import { codex } from './codex.mjs'
import { gpt } from './gpt.mjs'
import { antigravity } from './antigravity.mjs'
import { ollamaAgent } from './ollama.mjs'
import { readFileSync } from 'node:fs'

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

const chatgpt = {
  id: 'chatgpt', title: 'ChatGPT', role: 'executor', capabilities: ['text'],
  status: async () => ({ state: 'waiting', note: 'ждёт, пока ChatGPT сам заберёт задание' }),
}

for (const agent of [claude, codex, gpt, antigravity, chatgpt]) registerAgent(agent)

/**
 * Local models (Ollama on this machine): one entry each in local-models.json — id, title, model, the kinds of task it leads (an entry with "enabled": false is kept but not used)
 * (`lead`) or backs up (`backup`), and its options. Another local model is one more entry there; nothing else changes.
 */
const LOCAL_FILE = process.env.HUB_LOCAL_MODELS || './config-agents/local-models.json'
export const LOCAL_MODELS = (() => {
  try {
    const list = JSON.parse(readFileSync(LOCAL_FILE, 'utf8'))
    return Array.isArray(list) ? list.filter((m) => m && m.enabled !== false && /^[a-z][a-z0-9-]{1,30}$/.test(m.id) && typeof m.model === 'string' && !byId(m.id)) : []
  } catch {
    return []
  }
})()
for (const m of LOCAL_MODELS) registerAgent(ollamaAgent(m))
