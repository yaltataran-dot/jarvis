/**
 * The HTTP side of the voice aliases (voiceAlias.mjs): what the page asks and
 * what it gets back, as plain functions so the contract can be tested without a
 * server.
 *
 *   POST /voice-alias/lookup   { v, text }                              → { v, ok, hit, id?, intent?, params? , reason? }
 *   POST /voice-alias/propose  { v, heard, corrected?, intent, params } → { v, ok, id?, token?, status?, conflict?, duplicate?, reason? }
 *   POST /voice-alias/confirm  { v, id, token }                         → { v, ok, id?, status?, reason? }
 *
 * Every answer is a 200 with `ok` true or false — a refusal is an answer, never
 * an error status the page would have to treat — and the page takes anything but
 * `ok` and `hit` as a miss and goes on the way it always did. Unknown fields,
 * a version the bridge does not speak, a wrong type: refused before anything is
 * looked up or written. Confirming, rejecting and deleting by hand are not here:
 * they are the terminal's (memoryAdmin.mjs).
 *
 * The log carries ids and reasons, never a phrase.
 */
import { KnowledgeError } from './knowledge.mjs'
import { CONTRACT, SUPPORTED } from './voiceAlias.mjs'

export const VOICE_ALIAS_PATHS = Object.freeze({
  lookup: '/voice-alias/lookup',
  propose: '/voice-alias/propose',
  confirm: '/voice-alias/confirm',
})

/** The fields each request may carry. Anything else is refused. */
const FIELDS = {
  lookup: ['v', 'text'],
  propose: ['v', 'heard', 'corrected', 'intent', 'params'],
  confirm: ['v', 'id', 'token'],
}

const answer = (body) => ({ status: 200, body: { v: CONTRACT, ...body } })
const refuse = (reason) => answer({ ok: false, reason })

/**
 * @param {ReturnType<import('./voiceAlias.mjs').createVoiceAliases> | null} va  null when the feature is off or the file cannot hold it
 * @param {'lookup' | 'propose' | 'confirm'} route
 * @param {unknown} body  the parsed JSON
 */
export function handleVoiceAlias(va, route, body, { log = console.log, defer = (fn) => fn() } = {}) {
  if (!va) return refuse('disabled')
  if (!Object.hasOwn(FIELDS, route)) return refuse('bad-request')
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return refuse('bad-request')
  if (!SUPPORTED.includes(body.v)) return answer({ ok: false, reason: 'unsupported-version', supported: SUPPORTED })
  for (const key of Object.keys(body)) if (!FIELDS[route].includes(key)) return refuse('bad-request')
  try {
    if (route === 'lookup') {
      if (typeof body.text !== 'string') return refuse('bad-request')
      const r = va.lookup(body.text.slice(0, 1000))
      if (!r.hit) {
        log(`[voice-alias] miss reason=${r.reason}`)
        return answer({ ok: true, hit: false, reason: r.reason })
      }
      defer(() => {
        try {
          va.touch(r.id)
        } catch (err) {
          log(`[voice-alias] could not count a use of ${r.id}: ${err.message}`)
        }
      })
      log(`[voice-alias] hit id=${r.id} intent=${r.intent}`)
      return answer({ ok: true, hit: true, id: r.id, intent: r.intent, params: r.params })
    }
    if (route === 'propose') {
      const r = va.propose({ heard: body.heard, corrected: body.corrected, intent: body.intent, params: body.params })
      log(`[voice-alias] propose id=${r.id} ${r.duplicate ? 'duplicate' : r.conflict ? 'conflict' : 'candidate'}`)
      return answer(r)
    }
    if (!Number.isInteger(body.id) || typeof body.token !== 'string') return refuse('bad-request')
    const r = va.confirm(body.id, body.token, { via: 'voice' })
    log(`[voice-alias] confirm id=${r.id}${r.already ? ' (already)' : ''}`)
    return answer(r)
  } catch (err) {
    if (err instanceof KnowledgeError) {
      log(`[voice-alias] ${route} refused: ${err.code}`)
      return refuse(err.code)
    }
    log(`[voice-alias] ${route} failed: ${err?.message ?? err}`)
    return refuse('error')
  }
}
