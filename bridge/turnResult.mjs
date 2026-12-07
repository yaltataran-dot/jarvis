import { describeFailure, isRateLimit, rateLimitReset, turnFailed, turnFailureLog } from './failures.mjs'

export const LIMIT_PAUSE_FALLBACK_MS = 60_000
/** Never trust a parsed time to hold the model off for longer than this. */
export const LIMIT_PAUSE_MAX_MS = 6 * 60 * 60_000

/**
 * What to tell the browser when a turn ends badly. Plain sentences, because
 * whatever reaches the client is liable to be spoken.
 */
const resultFailures = (lang) =>
  lang === 'ru'
    ? {
        error_during_execution: 'Запрос прервался на полпути.',
        error_max_turns: 'Запрос шёл слишком долго и был остановлен.',
        error_max_budget_usd: 'Бюджет на этот запрос исчерпан.',
        error_max_structured_output_retries: 'Не удалось собрать ответ.',
        default: 'Запрос завершился без ответа.',
      }
    : {
        error_during_execution: 'The turn failed part way through.',
        error_max_turns: 'The turn ran too long and was stopped.',
        error_max_budget_usd: 'The budget for this turn ran out.',
        error_max_structured_output_retries: 'The answer could not be assembled.',
        default: 'The turn ended without an answer.',
      }

/** Translate the SDK's terminal result into an outcome for turns.mjs and update the model's state. */
export function createTurnOutcome({ modelLink, limit, lang, noLogin }) {
  const failures = resultFailures(lang)
  return (msg, { apiError, interrupted, seconds, tools, retryStatus, waited }) => {
    if (!turnFailed(msg, apiError)) {
      modelLink.reportOk()
      console.log(
        `[jarvis] turn ok in ${seconds()} s` +
          (tools.length ? ` · tools: ${tools.join(', ')}` : ''),
      )
      return {
        kind: 'ok',
        frame: { type: 'done', text: msg.result ?? '', costUsd: msg.total_cost_usd ?? null },
      }
    }
    if (interrupted && msg.subtype === 'error_during_execution' && !apiError) {
      console.log(
        `[jarvis] turn interrupted after ${seconds()} s` +
          (tools.length ? ` · tools: ${tools.join(', ')}` : ''),
      )
      return {
        kind: 'failed',
        frame: { type: 'error', message: failures[msg.subtype] ?? failures.default },
      }
    }
    if (isRateLimit(msg, apiError)) {
      // The limit: no request until it lifts (usageLimit.mjs).
      const reset = rateLimitReset(msg)
      const now = Date.now()
      const until = reset ? Math.min(reset.until, now + LIMIT_PAUSE_MAX_MS) : now + Math.min(Math.max(waited ?? 0, LIMIT_PAUSE_FALLBACK_MS), LIMIT_PAUSE_MAX_MS)
      limit.hold(until, reset?.clock ?? null)
      modelLink.reportFailure({ status: 429, error: apiError, until, clock: reset?.clock ?? null })
      console.error(
        `[jarvis] turn failed after ${seconds()} s: usage limit (429)` +
          ` · model paused until ${new Date(until).toLocaleTimeString()}`,
      )
      const blocked = limit.blocked()
      const clock = blocked ? blocked.clock : (reset?.clock ?? null)
      return {
        kind: 'rate',
        frame: noLogin(clock),
      }
    }
    modelLink.reportFailure({ status: msg.api_error_status ?? retryStatus, error: apiError, text: String(msg.result ?? '') })
    const blocked = modelLink.blockedReason()
    const described = blocked?.message ?? describeFailure(msg, apiError, lang)
    // The result of a failed turn can be the model's answer: it is described, never quoted (failures.mjs).
    console.error(turnFailureLog({ seconds: seconds(), result: msg, assistantError: apiError, tools }))
    // The specific cause when one is known; otherwise the subtype's
    // own sentence, as before.
    const generic = describeFailure({ subtype: 'unknown' }, null, lang)
    return {
      kind: 'failed',
      frame: {
        type: 'error',
        // A known cause outside JARVIS — the network, the VPN, the
        // service — rather than a fault of his own.
        ...(blocked ? { kind: 'unavailable' } : described !== generic ? { kind: 'service' } : {}),
        message:
          described !== generic
            ? described
            : (failures[msg.subtype] ?? failures.default),
      },
    }
  }
}
