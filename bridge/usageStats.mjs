/**
 * What the panel's Claude page shows: the model in use, the limits Claude itself reports, and counts of answers per day.
 * Numbers and names only — nothing said by or to the owner is ever passed in or kept.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { modelStateFile } from './modelLink.mjs'

const KEPT_DAYS = 60
const WINDOWS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included', 'overage']
const STATES = ['allowed', 'allowed_warning', 'rejected']
const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0)

/** Next to the model's own state file, so a stand that redirects one redirects both. */
export const usageFile = (env) => env.JARVIS_CLAUDE_USAGE_FILE?.trim() || join(dirname(modelStateFile(env)), 'claude-usage.json')

export function createUsageStats(file, { now = () => new Date() } = {}) {
  let data = { model: null, limits: {}, days: {} }
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (saved && typeof saved === 'object') data = { model: saved.model ?? null, limits: saved.limits ?? {}, days: saved.days ?? {} }
  } catch {}

  // Never in the way of an answer: a failed write is forgotten.
  const save = () => {
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 })
      renameSync(`${file}.tmp`, file)
    } catch {}
  }

  return {
    model(name) {
      if (typeof name !== 'string' || !/^[a-z0-9.\[\]-]{3,80}$/i.test(name) || data.model?.name === name) return
      data.model = { name, since: now().toISOString() }
      save()
    },
    /** The SDK's `rate_limit_info`: only the window, its state, the share used and the reset time are kept. */
    limit(info) {
      if (!WINDOWS.includes(info?.rateLimitType) || !STATES.includes(info.status)) return
      data.limits[info.rateLimitType] = {
        status: info.status,
        utilization: Number.isFinite(info.utilization) ? info.utilization : null,
        resetsAt: Number.isFinite(info.resetsAt) ? new Date(info.resetsAt * 1000).toISOString() : null,
        at: now().toISOString(),
      }
      save()
    },
    /** The SDK's `result` message of one turn. */
    turn(result) {
      const day = now().toISOString().slice(0, 10)
      const d = (data.days[day] ??= { turns: 0, errors: 0, ms: 0, inputTokens: 0, outputTokens: 0 })
      d.turns += 1
      if (result?.is_error) d.errors += 1
      d.ms += num(result?.duration_ms)
      d.inputTokens += num(result?.usage?.input_tokens)
      d.outputTokens += num(result?.usage?.output_tokens)
      for (const old of Object.keys(data.days).sort().slice(0, -KEPT_DAYS)) delete data.days[old]
      save()
    },
    read: () => structuredClone(data),
  }
}
