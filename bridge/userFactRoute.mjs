/**
 * The HTTP side of the user's facts (userFact.mjs), as plain functions so the
 * contract can be tested without a server.
 *
 *   POST /user-fact/get   { v }          → { v, ok, name }            name is null when nothing is kept
 *   POST /user-fact/save  { v, name }    → { v, ok, id, name, status } status: saved | unchanged | replaced
 *
 * Like the voice aliases: every answer is a 200 with `ok` true or false, a
 * refusal is an answer, unknown fields and versions are refused, and the page
 * treats anything but `ok` as «not kept» and goes on. A save is `ok` only when
 * the name can be read back; the log carries ids and statuses, never a name.
 */
import { KnowledgeError } from './knowledge.mjs'
import { CONTRACT, SUPPORTED } from './userFact.mjs'

export const USER_FACT_PATHS = Object.freeze({
  get: '/user-fact/get',
  save: '/user-fact/save',
})

const FIELDS = { get: ['v'], save: ['v', 'name'] }

const answer = (body) => ({ status: 200, body: { v: CONTRACT, ...body } })
const refuse = (reason) => answer({ ok: false, reason })

/**
 * @param {ReturnType<import('./userFact.mjs').createUserFacts> | null} uf  null when the feature is off or the file cannot hold it
 * @param {'get' | 'save'} route
 * @param {unknown} body
 */
export function handleUserFact(uf, route, body, { log = console.log } = {}) {
  if (!uf) return refuse('disabled')
  if (!Object.hasOwn(FIELDS, route)) return refuse('bad-request')
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return refuse('bad-request')
  if (!SUPPORTED.includes(body.v)) return answer({ ok: false, reason: 'unsupported-version', supported: SUPPORTED })
  for (const key of Object.keys(body)) if (!FIELDS[route].includes(key)) return refuse('bad-request')
  try {
    if (route === 'get') {
      const known = uf.get()
      log(`[user-fact] get ${known ? `id=${known.id}` : 'none'}`)
      return answer({ ok: true, name: known ? known.name : null })
    }
    if (typeof body.name !== 'string') return refuse('bad-request')
    const r = uf.save(body.name)
    log(`[user-fact] save id=${r.id} ${r.status}`)
    return answer({ ok: true, id: r.id, name: r.name, status: r.status })
  } catch (err) {
    if (err instanceof KnowledgeError) {
      log(`[user-fact] ${route} refused: ${err.code}`)
      return refuse(err.code)
    }
    log(`[user-fact] ${route} failed: ${err?.message ?? err}`)
    return refuse('error')
  }
}
