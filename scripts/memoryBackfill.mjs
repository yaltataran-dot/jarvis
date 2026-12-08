#!/usr/bin/env node
/**
 * Lessons from the owner's PAST corrections (owner TZ stage 3, §10/§12): every correction kept before stage 3 became a
 * knowledge candidate but never a lesson. This reads them back, finds the answer JARVIS had given (the result episode
 * just before the correction's feedback), and records the same lesson candidate learn.mjs records today.
 *
 *   node scripts/memoryBackfill.mjs corrections [--dir ./data] [--apply] [--limit 20]
 *
 * Dry run by default (prints what it would do). Idempotent: the lesson signature is the question + correction, so a
 * second run only counts occurrences it already has (it skips records it has seen: task_ref = the knowledge id).
 * Not every «нет, …» is a lesson: a correction is taken only when it says something (≥ 4 words) and JARVIS had
 * answered right before it. All of them stay CANDIDATES for the owner to confirm or reject — none is confirmed here.
 */
import { DB, knowledgeDir, openKnowledge } from '../bridge/knowledge.mjs'
import { createMemory } from '../bridge/memory.mjs'
import { recordCorrection } from '../bridge/learn.mjs'

const args = process.argv.slice(2)
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d)
if (args[0] !== 'corrections') {
  process.stderr.write('usage: memoryBackfill.mjs corrections [--dir D] [--apply] [--limit N]\n')
  process.exit(2)
}
const apply = args.includes('--apply')
const kb = openKnowledge({ dir: opt('dir', knowledgeDir()) })
const mem = createMemory(kb)
const db = kb[DB]
const words = (t) => (String(t).match(/[\p{L}\d]+/gu) ?? []).length
const rows = db.prepare("SELECT * FROM knowledge WHERE source LIKE '%:correction' AND status = 'active' ORDER BY id LIMIT ?").all(Number(opt('limit', 20)))
const report = { seen: rows.length, recorded: 0, already: 0, skipped: [] }
for (const k of rows) {
  if (db.prepare("SELECT 1 FROM lessons WHERE task_ref = ? AND source LIKE 'owner-correction:%'").get(String(k.id))) {
    report.already++
    continue
  }
  const fb = db.prepare("SELECT id FROM episodes WHERE kind = 'feedback' AND summary = ? ORDER BY id LIMIT 1").get(`correction: candidate #${k.id}`)
  const answer = fb && db.prepare("SELECT summary FROM episodes WHERE kind = 'result' AND project = ? AND id < ? AND id > ? - 6 ORDER BY id DESC LIMIT 1").get(k.project, fb.id, fb.id)
  const why = !fb ? 'no feedback episode' : !answer?.summary || /^answered (in|from)/.test(answer.summary) ? 'no answer text before it' : words(k.answer) < 4 ? 'says too little' : null
  if (why) {
    report.skipped.push({ id: k.id, why })
    continue
  }
  process.stdout.write(`#${k.id} «${k.question.slice(0, 60)}» → «${k.answer.slice(0, 70)}» (answer was «${answer.summary.slice(0, 60)}»)\n`)
  if (apply) {
    mem.transaction(() => recordCorrection(mem, { project: k.project, question: k.question, answer: k.answer, id: k.id }, answer.summary, 'voice'))
    report.recorded++
  }
}
process.stdout.write(`${apply ? '' : 'DRY RUN — '}${JSON.stringify(report)}\n`)
kb.close?.()
