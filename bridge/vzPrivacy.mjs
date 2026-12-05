/**
 * What a turn on the dispatcher's people data may leave behind (Vse-Zakazy: vz_detail, vz_find, vz_account).
 *
 * The model needs the names to answer the question in front of it; nothing needs them afterwards. So:
 *   transcripts  while JARVIS's own browser reads order pages (JARVIS_VZ_BROWSER=1) the Agent SDK writes no session
 *                transcript at all — a tool answer and the spoken reply would sit in it with names. The cost: a page
 *                whose socket dropped cannot resume its conversation (the resume handler finds no transcript and
 *                starts afresh, as it already does for an expired one). With the flag off nothing changes.
 *   memory       such a turn keeps no words: the answer is a fixed line, the question's episode is removed (it may name
 *                a person, and autolearn's recover() re-reads request episodes), autolearn is not given it, and it is
 *                not the «last question» a later correction could be saved against.
 *   later turns  once a session has read such details, a follow-up («а сколько у него заказов?») holds them in its
 *                context without calling the tool again: every later turn of that session is kept the same way, and
 *                nothing of the user's words is tried or kept, not even a «запомни».
 *   the turn's own words  a correction, a «запомни», a decision, a next step, a «да» are read at the START of a turn,
 *                before anyone knows whether it will call a VZ tool. They are tried there (trialRun: written and
 *                rolled back, so the model is told what they would make) and written for real at the END only if no
 *                VZ tool was announced in the turn. The question's episode waits for the end too. Nothing is decided
 *                from the words themselves.
 * Phone numbers never reach the model at all: the browser adapter answers `phone: null`.
 */

import { DB } from './knowledge.mjs'

export const VZ_PERSONAL_TOOL = /__(?:vz_detail|vz_find|vz_account)$/
/** The dispatcher store's tools (dispatcherStore.mjs) carry names and links between people: personal as well. dz_freshness holds no one. */
export const DZ_PERSONAL_TOOL = /__(?:dz_order|dz_find_field|dz_search_text|dz_client_orders|dz_driver_orders|dz_by_phone)$/

export const vzBrowserOn = (env = process.env) => env.JARVIS_VZ_BROWSER === '1'

/** Agent SDK `persistSession`: no transcripts while the browser reads people's details. */
export const persistSessions = (env = process.env) => !vzBrowserOn(env)

export const isVzPersonalTurn = (tools = []) => tools.some((t) => VZ_PERSONAL_TOOL.test(String(t)) || DZ_PERSONAL_TOOL.test(String(t)))

/**
 * Runs `fn` against the memory and takes everything it wrote back: the user's words are TRIED at the start of a turn,
 * so the model is told truthfully what they would make, and written for real only at its end, once the turn is known
 * to have read no one's details. `fn` must be synchronous — node:sqlite is, and so are propose() and step() — so no
 * other connection's write can fall inside the trial. The modules' own tx() nest as savepoints while it runs.
 */
export function trialRun(kb, fn) {
  const db = kb?.[DB]
  if (!db) throw new Error('trialRun needs a knowledge base from openKnowledge')
  if (db.isTransaction) throw new Error('trialRun cannot start inside a transaction')
  try {
    db.exec('BEGIN IMMEDIATE')
  } catch (err) {
    // The file is busy elsewhere. A trial only tells the model what the words would make; without it the turn goes on,
    // and the question is answered. Thrown, the raw «database is locked» became the whole answer.
    if (!/locked|busy/i.test(String(err?.message ?? err))) throw err
    console.warn('[memory] the base is busy: this turn\'s words were not tried')
    return { learned: { action: 'none' }, captured: { action: 'busy' } }
  }
  try {
    const out = fn()
    if (out && typeof out.then === 'function') throw new Error('trialRun takes synchronous work only')
    return out
  } finally {
    // Whatever happened inside — an error included — nothing of it stays. If SQLite already ended the transaction
    // itself, there is nothing to roll back, and the error that did it is the one the caller sees.
    if (db.isTransaction) db.exec('ROLLBACK')
  }
}

/** The answer's place in memory for such a turn. */
export const VZ_SAID = 'ответ по данным диспетчерской (личные сведения не сохраняются)'

/** What memory may keep of a finished turn: one that used these tools, or any later turn of a session that did (`sticky`). */
export function vzTurnKeep(tools = [], { sticky = false } = {}) {
  const personal = sticky || isVzPersonalTurn(tools)
  return { personal, keepAnswer: !personal, keepRequest: !personal, learn: !personal }
}
