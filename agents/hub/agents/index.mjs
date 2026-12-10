/** Trusted adapters register here. Capabilities describe an adapter; delegation declares the job contracts it implements. */
import { claude } from './claude.mjs'
import { codex } from './codex.mjs'
import { gpt } from './gpt.mjs'
import { antigravity } from './antigravity.mjs'
import { ollamaAgent } from './ollama.mjs'
import { readFileSync } from 'node:fs'
import { codeTimezone, isLocalModelId, isRegistryLabel, validateDescriptor } from '../registry.mjs'

const codeCategories = ['code', 'fix', 'test', 'review', 'research', 'diagnose', 'analyze']
const metadata = {
  claude: { type: 'observe', mode: 'observe', categories: [], security: ['hub-observe-only'] },
  chatgpt: { type: 'external-client', mode: 'manual', categories: ['text'], security: ['owner-message'] },
  antigravity: { type: 'cli', categories: codeCategories, security: ['region-blocked'], unit: 'code-attempts', perDay: 60 },
}

function descriptorFor(agent) {
  const entry = agent.registryMetadata ?? (Object.hasOwn(metadata, agent.id) ? metadata[agent.id] : null)
  if (!entry) return null
  const { type, mode = 'auto', categories, tools = [], security = [], unit = 'tasks', perDay = null } = entry
  const label = type === 'local-http' ? 'local-model ' + agent.id : isRegistryLabel(agent.title) ? agent.title : agent.id
  return {
    id: agent.id, label, connection: { type }, categories, execution: { mode }, tools, security,
    limits: { unit, perDay, timezone: codeTimezone(agent.id) }, slot: mode === 'auto' ? agent.slot ?? agent.id : null,
  }
}

const descriptors = new WeakMap()
export const descriptorOf = agent => structuredClone(descriptors.get(agent))


export const AGENTS = []
export function registerAgent(agent) {
  addAgent(agent, 'descriptor' in (agent ?? {}) ? agent.descriptor : descriptorFor(agent ?? {}))
}

function addAgent(agent, descriptor) {
  if (!agent?.id || typeof agent.status !== 'function' || byId(agent.id))
    throw new Error('Invalid or duplicate agent adapter')
  descriptors.set(agent, validateDescriptor(descriptor, agent.id))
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
const localModels = (() => {
  try {
    const list = JSON.parse(readFileSync(LOCAL_FILE, 'utf8'))
    return Array.isArray(list) ? list.filter((m) => m && m.enabled !== false && isLocalModelId(m.id) && typeof m.model === 'string') : []
  } catch {
    return []
  }
})()
export const LOCAL_MODELS = []
for (const m of localModels) {
  if (m.id === 'dot' || byId(m.id)) {
    console.warn('[hub] duplicate local model skipped:', m.id)
    continue
  }
  const agent = ollamaAgent(m)
  try {
    registerAgent(agent)
    LOCAL_MODELS.push(m)
  } catch {
    console.warn('[hub] invalid local model descriptor skipped:', m.id)
  }
}
