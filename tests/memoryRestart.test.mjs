import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * Long-term memory across REAL process restarts: every step below runs in its own `node` process on the same data
 * directory, so nothing survives between them except what reached the file. A new process is a new dialog: it has
 * no history, no pending offer, no «last question» — a fact found there came from the stored knowledge alone.
 */

const BRIDGE = new URL('../bridge/', import.meta.url).href
let dir

before(() => { dir = mkdtempSync(join(tmpdir(), 'jarvis-restart-')) })
after(() => rmSync(dir, { recursive: true, force: true }))

/** Runs `body` as a fresh process (one dialog) against the shared data dir; returns what it printed as JSON. */
function dialog(body) {
  const code = `
    import { openKnowledge } from '${BRIDGE}knowledge.mjs'
    import { createMemory } from '${BRIDGE}memory.mjs'
    import { propose } from '${BRIDGE}learn.mjs'
    import { createPending, offerRemember, step } from '${BRIDGE}memoryCapture.mjs'
    import { recall, formatRecall } from '${BRIDGE}recall.mjs'
    const kb = openKnowledge({ dir: process.argv[1] })
    const mem = createMemory(kb)
    const deps = { kb, mem }
    const pending = createPending()
    const say = (text, o = {}) => {
      const learned = propose(mem, text, { project: 'yug-transfer', ...o })
      offerRemember(pending, learned)
      return learned
    }
    const out = await (async () => { ${body} })()
    kb.close()
    console.log(JSON.stringify(out))
  `
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, dir], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout.trim().split('\n').pop())
}

const rows = () => {
  const db = new DatabaseSync(join(dir, 'knowledge.db'), { readOnly: true })
  try { return db.prepare("select id, status, confidence, provenance, source, answer, created_at, related_id from knowledge where answer like '%диспетчерск%' order by id").all() } finally { db.close() }
}

test('a fact told in one dialog is written to the file, read back, and found in a new process', () => {
  const saved = dialog(`
    const l = say('запомни, что диспетчерская принимает заказы с 8 до 20 по Москве')
    const r = step(deps, pending, 'да')
    return { learned: l.action, saved: r.action }
  `)
  assert.equal(saved.learned, 'candidate')
  assert.equal(saved.saved, 'saved')
  const [row] = rows()
  assert.equal(row.confidence, 'verified', 'in the file, verified')
  assert.equal(row.provenance, 'user-confirmed', 'by the user')
  assert.equal(row.source, 'voice:remember', 'with its source')
  assert.ok(row.created_at, 'and its time')

  const found = dialog(`
    const r = recall(mem, 'до скольки диспетчерская принимает заказы', { project: 'yug-transfer' })
    return { text: formatRecall(r, 'ru'), n: r.knowledge.length }
  `)
  assert.ok(found.n >= 1)
  assert.match(found.text, /с 8 до 20/)
})

test('telling it again, after another restart, makes no duplicate', () => {
  const before = rows().length
  const again = dialog(`
    const l = say('запомни, что диспетчерская принимает заказы с 8 до 20 по Москве')
    const r = l.action === 'duplicate' && l.verified === false ? step(deps, pending, 'да') : null
    return { learned: l.action, confirmed: r?.action ?? null }
  `)
  assert.equal(again.learned, 'duplicate')
  assert.equal(rows().length, before, 'the same record, not a second one')
})

test('a changed value is not a second live fact: it waits as a candidate pointing at the old one, and replaces it only when confirmed', () => {
  const told = dialog(`
    const l = say('запомни, что диспетчерская принимает заказы с 9 до 21 по Москве')
    return { learned: l.action, relatedId: l.relatedId ?? null, id: l.id }
  `)
  assert.equal(told.learned, 'conflict', 'seen as another value of the same fact')
  let all = rows()
  assert.equal(all.filter((r) => r.status === 'active' && r.confidence === 'verified').length, 1, 'still one live verified value')
  assert.match(all.find((r) => r.confidence === 'verified').answer, /с 8 до 20/, 'the old one stands until the new one is confirmed')

  // Settled as the owner's policy of 2026-10-25 says (a terminal): confirming the candidate replaces its rival.
  const settled = dialog(`
    const r = kb.confirm(${told.id})
    return { superseded: r.superseded }
  `)
  assert.equal(settled.superseded.length, 1)
  all = rows()
  assert.equal(all.filter((r) => r.status === 'active').length, 1, 'one active version')
  assert.ok(all.some((r) => r.status === 'superseded' && /с 8 до 20/.test(r.answer)), 'the old one stays as history')

  const found = dialog(`
    const r = recall(mem, 'до скольки диспетчерская принимает заказы', { project: 'yug-transfer' })
    return { text: formatRecall(r, 'ru') }
  `)
  assert.match(found.text, /с 9 до 21/)
  assert.doesNotMatch(found.text, /с 8 до 20/)
})

test('an unrelated new fact is not mistaken for a correction', () => {
  const r = dialog(`
    const l = say('запомни, что отчёты по водителям отправляются в пятницу вечером')
    return { learned: l.action }
  `)
  assert.equal(r.learned, 'candidate')
})

test('a secret is never kept as a fact', () => {
  const r = dialog(`
    const l = say('запомни, что мой ключ sk-ant-api03-AbCdEf0123456789AbCdEf0123456789AbCd')
    return { learned: l.action }
  `)
  assert.equal(r.learned, 'refused')
})
