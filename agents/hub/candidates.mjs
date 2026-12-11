// Sub-stage 5.7, part 2: memory candidates without duplicates. The hub never writes the shared memory (UKB) itself:
// it prepares candidate drafts from VERIFIED results and keeps them in an outbox for the coordinator, who submits them.
// This module is pure: normalization, secret refusal, exact and near-duplicate detection, bounded outbox.
import { createHash } from 'node:crypto'

export const CANDIDATE = Object.freeze({
  maxText: 1500, minText: 40, maxQuestion: 200, outbox: 200, submitted: 2000, near: 0.8, // Jaccard over word 3-grams
})
const SECRETISH = /(?:\b[A-Za-z0-9+/_=-]{40,}\b|api[_-]?key|secret|password|парол[ьяю]|токен|token|bearer\s+[a-z0-9._-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:sk|ghp|xox[bp])-[a-z0-9_-]{16,})/i

export const normalize = (text) => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
export const fingerprintOf = (text) => createHash('sha256').update(normalize(text)).digest('hex')
const grams = (text) => {
  const w = normalize(text).split(' ').filter(Boolean)
  const out = new Set()
  for (let i = 0; i + 2 < w.length || (i === 0 && w.length); i++) out.add(w.slice(i, i + 3).join(' '))
  return out
}
export function similarity(a, b) {
  const x = grams(a), y = grams(b)
  if (!x.size || !y.size) return 0
  let hit = 0
  for (const g of x) if (y.has(g)) hit++
  return hit / (x.size + y.size - hit)
}

/** Builds a draft from a verified node result; null with a reason when it must not become a candidate. */
export function draftFrom({ graphId, nodeId, project, question, text, verified }) {
  if (!verified) return { skip: 'not-verified' }
  const body = String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim()
  if (body.length < CANDIDATE.minText) return { skip: 'too-short' }
  if (SECRETISH.test(body) || SECRETISH.test(String(question ?? ''))) return { skip: 'secret-like' }
  return { draft: {
    graphId, nodeId, project,
    question: String(question ?? '').replace(/\s+/g, ' ').trim().slice(0, CANDIDATE.maxQuestion),
    text: body.slice(0, CANDIDATE.maxText),
    fingerprint: fingerprintOf(body.slice(0, CANDIDATE.maxText)),
  } }
}

export function rememberSubmitted(hashes, fingerprint) {
  return [...hashes.filter(hash => hash !== fingerprint), fingerprint].slice(-CANDIDATE.submitted)
}

/**
 * Adds a draft to the outbox (array of {id?, fingerprint, text, status}) unless an equal or near-equal text is already there
 * or already known to the memory (`known` = texts the coordinator fetched from UKB for this project, optional).
 * Returns an addition, duplicate, or capacity refusal and mutates only `outbox`.
 */
export function enqueue(outbox, draft, { known = [], submitted = [], now = new Date().toISOString() } = {}) {
  if (submitted.includes(draft.fingerprint)) return { added: false, duplicateOf: 'submitted', exact: true }
  for (const item of outbox) {
    if (item.project === draft.project && item.fingerprint === draft.fingerprint) return { added: false, duplicateOf: item.id ?? 'outbox', exact: true }
    if (item.project === draft.project && similarity(item.text, draft.text) >= CANDIDATE.near) return { added: false, duplicateOf: item.id ?? 'outbox', exact: false }
  }
  for (const text of known) if (fingerprintOf(text) === draft.fingerprint || similarity(text, draft.text) >= CANDIDATE.near) return { added: false, duplicateOf: 'memory', exact: fingerprintOf(text) === draft.fingerprint }
  if (outbox.length >= CANDIDATE.outbox) {
    const old = outbox.findIndex(item => item.status !== 'new')
    if (old === -1) return { added: false, reason: 'outbox-full', count: outbox.length }
    outbox.splice(old, 1)
  }
  const id = `c-${createHash('sha256').update(`${draft.project}|${draft.fingerprint}`).digest('hex').slice(0, 12)}` // per project: equal texts in two projects are two rows
  outbox.push({ ...draft, id, status: 'new', createdAt: now })
  return { added: true, id }
}
