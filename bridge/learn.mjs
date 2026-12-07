/**
 * Learning from what the user says: «запомни…», «нет, правильно…», «забудь…».
 *
 * Every phrase is NOT a rule. Only an explicit request to remember, or a
 * correction of the answer just given, is a candidate at all — and a candidate
 * is all it becomes here: an UNVERIFIED knowledge record (provenance `extracted`).
 * Speech is misheard (the base on the VPS holds a «verified» answer that reads
 * like one), so a spoken «запомни» does not verify anything by itself. The
 * candidate of a «запомни» is read back to the user and confirmed by a «да» on
 * the next turn (memoryCapture.mjs, confirmRemember); it goes to the project the
 * phrase names, else to the user's profile. A correction is confirmed in a
 * terminal (`node scripts/kb.mjs review`), as any other candidate.
 *
 * Before a candidate is made: a credential is refused; the same thing already
 * stored is a duplicate and nothing new is written; a different answer to a
 * question already answered is saved as a candidate that points at the record
 * it contradicts (relatedId), for the user to settle — recall marks it
 * disputed, so it never overrides what the user confirmed. What a fact is about
 * (its question, the object it names) and what it says (valueKey) are told
 * apart: the same question with another value is never "the same again".
 *
 * A short correction — «нет, правильно: янтарный», «не синий, а зелёный» — is
 * pinned to the last question only while that is plainly what it answers: the
 * question is recent (CONTEXT_MS), of the same project, and names at most one
 * object, and «не синий» is what the last answer said. Otherwise nothing is
 * written and the user is asked to say it in full (action `incomplete`).
 *
 * «Забудь» never deletes: it finds what it would mean and says how to delete it
 * by hand. Repeating a claim does not make it truer — a second «запомни» of the
 * same thing is the same candidate, not a confirmation.
 *
 * No model is called; the bridge decides with this alone.
 */
import { createHash } from 'node:crypto'
import { correctionQuality } from './candidateQuality.mjs'
import { DB } from './knowledge.mjs'
import { DEFAULT_PROJECT, KnowledgeError, questionKey } from './knowledge.mjs'
import { redact } from './computer.mjs'
import { namedProject } from './memoryQuery.mjs'
import { objectIds, overlap, refines, sameObject, stemQuery, stems, valueKey } from './memoryText.mjs'

/** Where the user's own confirmed words about himself live (carryOver.mjs reads them into every session). */
const PROFILE_TOPIC = 'пользователь'

/** More voice candidates than this waiting for review and new ones are refused, not piled up. */
export const PENDING_MAX = 50
/** A record with no question shares this much of a new one's words, both ways, and names the same object: the same subject. */
const SUBJECT = 0.5
/** A correction is about the last question only this long after it was answered. */
export const CONTEXT_MS = 5 * 60_000

const LEAD = String.raw`^(?:(?:джарвис|jarvis)[\s,!.]+)?(?:(?:пожалуйста|please)[\s,]+)?`
const REMEMBER = new RegExp(`${LEAD}(?:запомни(?:те)?|remember)(?:[\\s,]+(?:что|that))?[\\s,:—-]+(.+)$`, 'iu')
const FORGET = new RegExp(`${LEAD}(?:забудь(?:те)?|forget)(?:[\\s,]+(?:что|about|that))?[\\s,:—-]+(.+)$`, 'iu')
const CORRECTION = new RegExp(
  String.raw`^(?:нет|не так|неправильно|неверно|ты ошиб\p{L}*|это не так|no|wrong|that's wrong|that is wrong)[\s,.!:—-]+` +
    String.raw`(?:(?:на самом деле|правильно|правильный ответ|верно|actually|the right answer is|it is)[\s,:—-]*)?(.+)$`,
  'iu',
)
const ACTUALLY = /^(?:на самом деле|actually)[\s,:—-]+(.+)$/iu
/**
 * A correction that cannot be kept as it stands, but is plainly one: it carries «правильно / на самом деле …»
 * with a single word after it, or it says «неправильно» and names nothing. It is not saved (one word cannot be pinned
 * to an answer without guessing what it answers), and the user is told, instead of it vanishing. A bare «нет, …»
 * with one word stays unread: «нет, спасибо» is no correction.
 */
const EXPLICIT = /(?:^|[\s,:—-])(?:правильно|правильный ответ|на самом деле|верно|actually|the right answer is)(?=[\s,:—-]|$)/iu
const WRONG_ONLY = /^(?:(?:нет|no)[\s,.!:—-]+)?(?:не так|неправильно|неверно|ты ошиб\p{L}*|это не так|that's wrong|that is wrong|wrong)[\s,.!]*$/iu
/** «Исправь предыдущее значение» names no value; «исправь на зелёный» does. */
const FIX = /^(?:(?:джарвис|jarvis)[\s,!.]+)?(?:исправь|исправьте|поправь|поправьте|измени|измените)(?:\s+(?:предыдущ\p{L}*|прошл\p{L}*|последн\p{L}*|эт\p{L}*))?(?:\s+(?:значени\p{L}*|ответ\p{L}*|запис\p{L}*))?(?:\s+на\s+(.+))?$/iu
/** «Не синий, а зелёный»: a correction only when the last answer said «синий» (propose checks it). */
const NOT_BUT = /^не\s+([^,]+?)\s*,?\s+а\s+(.+)$/iu
/** One word after «правильно» that is no value: a thanks, a wave-off, the marker itself. */
const NOT_A_VALUE = new Set(['спасибо', 'благодарю', 'хорошо', 'ладно', 'ок', 'окей', 'понятно', 'ясно', 'пожалуйста', 'извини', 'прости', 'ничего', 'стоп', 'отмена', 'правильно', 'верно', 'неправильно', 'неверно', 'thanks', 'ok', 'okay'])

const RULE = /^(?:всегда|никогда|не\s|нельзя|перед\s|после\s|когда\s|если\s|always|never|don't|do not|before|after|when|if)/iu
const PREFERENCE = /(?:люблю|предпочитаю|нравится|не люблю|prefer|i like|i love)/iu

const tidy = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().replace(/[.!]+$/, '')

/**
 * What a phrase asks to be learned, if anything. A correction says whether it is plainly one (`explicit`:
 * «правильно», «неправильно», «исправь»), which a bare «нет, …» is not.
 * @returns {null | { type: 'remember' | 'correction' | 'forget', content: string, kind: string, explicit?: boolean, short?: boolean, replaced?: string, incomplete?: string }}
 */
export function detect(text) {
  const t = tidy(text)
  if (!t) return null
  const kindOf = (c) => (RULE.test(c) ? 'rule' : PREFERENCE.test(c) ? 'preference' : 'fact')
  let m = REMEMBER.exec(t)
  if (m && tidy(m[1]).length >= 3) return { type: 'remember', content: tidy(m[1]), kind: kindOf(tidy(m[1])) }
  m = FORGET.exec(t)
  if (m && tidy(m[1]).length >= 3) return { type: 'forget', content: tidy(m[1]), kind: 'fact' }
  // A correction says something: «нет, спасибо» or «нет, не надо» is not one.
  const explicit = EXPLICIT.test(t)
  m = CORRECTION.exec(t) ?? ACTUALLY.exec(t)
  if (m && stems(m[1]).length >= 2) return { type: 'correction', content: tidy(m[1]), kind: kindOf(tidy(m[1])), explicit: explicit || !!ACTUALLY.exec(t) }
  // One word after «правильно» is a value for the last question — if there is one to pin it to (propose).
  if (m && stems(m[1]).length === 1 && explicit && !NOT_A_VALUE.has(tidy(m[1]).toLowerCase())) {
    return { type: 'correction', content: tidy(m[1]), kind: 'fact', explicit: true, short: true }
  }
  if (WRONG_ONLY.test(t)) return { type: 'correction', content: '', kind: 'fact', explicit: true, incomplete: 'no-value' }
  m = FIX.exec(t)
  if (m) {
    const value = tidy(m[1])
    if (!value || NOT_A_VALUE.has(value.toLowerCase())) return { type: 'correction', content: '', kind: 'fact', explicit: true, incomplete: 'no-value' }
    return { type: 'correction', content: value, kind: 'fact', explicit: true, short: stems(value).length < 2 }
  }
  m = NOT_BUT.exec(t)
  if (m && stems(m[2]).length >= 1 && !NOT_A_VALUE.has(tidy(m[2]).toLowerCase())) {
    return { type: 'correction', content: tidy(m[2]), kind: 'fact', short: stems(m[2]).length < 2, replaced: tidy(m[1]) }
  }
  return null
}

/**
 * The same fact already stored: about the same thing (the same question, or none) AND saying the same value.
 * A shared question, or most of the words shared, is not enough: «цвет объекта Север-17 синий» and
 * «… янтарный» are four words of five alike and two different values.
 */
function findSame(kb, { question, answer, project }) {
  const value = valueKey(answer)
  if (!value) return null
  if (question) {
    const same = kb.findExact(question, { project }).find((r) => valueKey(r.answer) === value)
    if (same) return same
  }
  const match = stemQuery(stems(answer))
  if (!match) return null
  return (
    kb
      .search(null, { match, project, limit: 10 })
      .find((r) => (!question || !r.question || questionKey(r.question) === questionKey(question)) && valueKey(r.answer) === value) ?? null
  )
}

/**
 * The record a new value stands against, the confirmed one first: another value to the same question; or,
 * with no question, a record with none either that names the same object and shares most of the words.
 * `refines` when the new value only adds to the old one («янтарный» → «янтарный с белой полосой»).
 */
function findOther(kb, { question, answer, project }) {
  const value = valueKey(answer)
  let rows = []
  if (question) rows = kb.findExact(question, { project }).filter((r) => valueKey(r.answer) !== value)
  else {
    const ids = objectIds(answer)
    const want = stems(answer)
    const match = stemQuery(want)
    // A fact need not name an object («Север-17»): «диспетчерская работает с 8 до 20» is overwritten by «… с 9 до 21» all the same.
    // With no object named, sameObject() lets the words alone decide, at the same SUBJECT overlap both ways.
    if (match) {
      rows = kb
        .search(null, { match, project, limit: 10 })
        .filter((r) => !r.question && sameObject(ids, r.answer) && valueKey(r.answer) !== value && overlap(want, r.answer) >= SUBJECT && overlap(stems(r.answer), answer) >= SUBJECT)
    }
  }
  const other = rows.find((r) => r.verified) ?? rows[0] ?? null
  return other ? { other, refines: refines(other.answer, answer) } : null
}

/**
 * The question a correction is about, or why there is none: no question, an old one, one of another
 * project, or one that names several objects for a value that names none of them.
 */
function contextOf(ev, { lastQuestion, lastProject, lastAt, lastAnswer, project, now }) {
  const question = tidy(lastQuestion)
  if (!question) return { why: 'no-context' }
  if (lastAt && now().getTime() - new Date(lastAt).getTime() > CONTEXT_MS) return { why: 'no-context' }
  if (lastProject && lastProject !== project) return { why: 'no-context' }
  const asked = objectIds(question)
  const named = objectIds(ev.content)
  // A value naming an object the question was not about belongs to another question.
  if (asked.size && named.size && !sameObject(asked, named)) return { why: 'other-object' }
  if (asked.size > 1 && !named.size) return { why: 'ambiguous' }
  // «Не синий, а …» corrects an answer that said «синий»; without it, «не сейчас, а потом» is no correction.
  if (ev.replaced && !(lastAnswer && overlap(stems(ev.replaced), lastAnswer) === 1 && stems(ev.replaced).length)) return { why: 'not-a-correction' }
  return { question }
}

/** The same question and correction describe one lesson, even if the wrong answer changes. */
export function recordCorrection(mem, rec, lastAnswer, source) {
  const { project, question, answer, id } = rec
  const key = JSON.stringify([questionKey(question), valueKey(answer)])
  const signature = `owner-correction:${createHash('sha256').update(key).digest('hex')}`
  const questionExcerpt = question.slice(0, 100)
  const excerpt = redact(lastAnswer).slice(0, 198 - questionExcerpt.length)
  mem.lessons.record({
    project, signature, problem: `${questionExcerpt}: ${excerpt}`, conditions: question,
    cause: 'предположительно: устаревший или неверный факт в ответе',
    fix: `Правильно: ${answer}`, source: `owner-correction:${source}`, taskRef: String(id),
  })
}

export function shouldSkipRemember(type, factProposal) {
  return type === 'remember' && Boolean(factProposal)
}

/**
 * Act on a phrase: make a candidate, or say why not.
 *
 * @param {object} mem          createMemory's object (or `{ kb }`)
 * @param {string} text         what the user said
 * @param {object} [o]
 * @param {string} [o.project]
 * @param {string} [o.lastQuestion]  the question the last answer was to — a correction is about it
 * @returns {{ action: 'none' | 'candidate' | 'duplicate' | 'conflict' | 'refused' | 'forget', type?: string, id?: number, relatedId?: number, reason?: string, matches?: number[] }}
 */
export function propose(
  mem, text,
  { project = DEFAULT_PROJECT, lastQuestion = '', lastProject = null, lastAt = null, lastAnswer = '', source = 'voice', now = () => new Date(), factProposal = null } = {},
) {
  const ev = detect(text)
  if (!ev || shouldSkipRemember(ev.type, factProposal)) return { action: 'none' }
  const kb = mem?.kb
  if (!kb) return { action: 'refused', type: ev.type, reason: 'no-knowledge-base' }
  const feedback = (summary, outcome) => {
    try {
      mem.episodes?.add({ project, kind: 'feedback', summary, outcome })
    } catch {
      // A record of the feedback is a nicety; the decision stands without it.
    }
  }

  if (ev.type === 'forget') {
    const want = stems(ev.content)
    const match = stemQuery(want)
    const matches = match ? kb.search(null, { match, project, limit: 10 }).filter((r) => overlap(want, `${r.question} ${r.answer}`) >= 0.5).map((r) => r.id) : []
    feedback(`forget requested (${matches.length} match)`, 'forget')
    return { action: 'forget', type: 'forget', matches }
  }

  let question = ''
  if (ev.type === 'correction') {
    const c = contextOf(ev, { lastQuestion, lastProject, lastAt, lastAnswer, project, now })
    // A bare «нет, …» with nothing to correct is just talk; so is «не X, а Y» about something never said.
    if (c.why === 'not-a-correction' || (c.why && !ev.explicit && !ev.incomplete)) return { action: 'none' }
    // Plainly a correction, but what it corrects or what the value is cannot be told: nothing is written,
    // nothing is guessed, and the user is asked to say it in full.
    const why = ev.incomplete ?? c.why
    if (why) {
      feedback(`correction: not kept (${why})`, 'incomplete')
      return { action: 'incomplete', type: 'correction', reason: why, content: ev.content }
    }
    question = c.question
    // Worth a review at all? A scrap, small talk, a «не сейчас» or an instruction about behaviour is not made a
    // candidate; the owner hears why (owner TZ 07.12.2026, §6).
    const quality = correctionQuality(ev.content, question)
    if (!quality.ok) {
      feedback(`correction: not kept (${quality.reason})`, 'filtered')
      return { action: 'incomplete', type: 'correction', reason: quality.reason, content: ev.content }
    }
    ev.why = quality.why
  }
  // «Запомни …» is the user's own word: it goes to the project it names, else to the user's profile
  // (shared, «пользователь»), where a confirmed record reaches every later session (carryOver.mjs).
  const target = ev.type === 'remember' ? (namedProject(text) ?? 'shared') : project
  const topic = ev.type === 'remember' && target === 'shared' ? PROFILE_TOPIC : ''
  try {
    const same = findSame(kb, { question, answer: ev.content, project: target })
    // Saying it again is not evidence: no new record, nothing verified. Only a confirmed record is "already
    // remembered"; the same words still waiting as a candidate are that candidate, offered again for a «да».
    const duplicate = (same) => {
      feedback(`${ev.type}: duplicate of #${same.id}`, 'duplicate')
      return { action: 'duplicate', type: ev.type, id: same.id, verified: same.verified, project: same.project, content: same.answer, own: same.project === target }
    }
    if (same) return duplicate(same)
    // One queue for every voice candidate, whatever its project: what waits for review is bounded as a whole.
    const pending = kb.list({ confidence: 'unverified', limit: 200 }).filter((r) => r.source.startsWith(`${source}:`)).length
    if (pending >= PENDING_MAX) {
      feedback(`${ev.type}: refused, ${pending} candidates waiting`, 'refused')
      return { action: 'refused', type: ev.type, reason: 'queue-full' }
    }
    // Another value for what is already stored is never written over it: it is a candidate pointing at it.
    const rel = findOther(kb, { question, answer: ev.content, project: target })
    const other = rel?.other ?? null
    const relation = other ? (rel.refines ? 'refines' : 'contradicts') : null
    const add = () => kb.add({
      kind: ev.kind, project: target, topic, question, answer: ev.content, provenance: 'extracted',
      source: `${source}:${ev.type}`, relatedId: other?.id ?? null, trackCandidate: ev.type === 'correction',
    })
    const previous = ev.type === 'correction' && tidy(lastAnswer)
    const rec = previous && mem.lessons
      ? mem.transaction(() => {
        const saved = add()
        if (!saved.duplicate) recordCorrection(mem, saved, previous, source)
        return saved
      })
      : add()
    if (rec.duplicate) return duplicate(rec)
    // Where it came from and why it is worth keeping, with the candidate (shown in the review desk as evidence).
    if (ev.why) try {
      kb[DB]?.prepare("UPDATE knowledge SET evidence = ? WHERE id = ? AND evidence = ''").run(ev.why.slice(0, 600), rec.id)
    } catch {
      // The candidate stands without its note.
    }
    feedback(`${ev.type}: candidate #${rec.id}${other ? ` ${relation} #${other.id}` : ''}`, other ? 'conflict' : 'candidate')
    // A «запомни» that only adds to a record with no question is offered for a «да» like any other;
    // one that says otherwise, or another answer to a question, is settled in a terminal.
    if (other && !(relation === 'refines' && !question)) {
      return { action: 'conflict', type: ev.type, id: rec.id, relatedId: other.id, relation, relatedVerified: other.verified, question, content: rec.answer }
    }
    return { action: 'candidate', type: ev.type, id: rec.id, project: target, content: rec.answer, question, relatedId: other?.id ?? null, relation }
  } catch (err) {
    const reason = err instanceof KnowledgeError ? err.code : 'error'
    feedback(`${ev.type}: refused (${reason})`, 'refused')
    return { action: 'refused', type: ev.type, reason }
  }
}

/** Why a correction was not kept, as the model is told it. */
const INCOMPLETE_RU = {
  'no-value': 'в ней нет самого значения',
  'no-context': 'непонятно, к какому вопросу она относится (предыдущего вопроса нет, он давний или о другом проекте)',
  ambiguous: 'в предыдущем вопросе несколько объектов, и непонятно, к какому относится значение',
  'other-object': 'она называет другой объект, чем предыдущий вопрос',
  fragment: 'в ней нет понятного значения или неясен вопрос — это обрывок фразы',
  'small-talk': 'это реплика разговора или команда остановки, а не исправление',
  temporary: 'это временное указание без долгой пользы',
  'behaviour-rule': 'это указание о том, как мне себя вести, а не исправление факта; правило сохраняется только по прямой просьбе «запомни правило: …» с подтверждением',
}
const INCOMPLETE_EN = {
  'no-value': 'it names no value',
  'no-context': 'it is unclear which question it corrects (none, an old one, or one about another project)',
  ambiguous: 'the last question named several objects and the value names none of them',
  'other-object': 'it names another object than the last question',
  fragment: 'it is a scrap with no clear value or question',
  'small-talk': 'it is conversation or a stop, not a correction',
  temporary: 'it is a temporary instruction of no lasting use',
  'behaviour-rule': 'it is an instruction about behaviour, not a corrected fact; a rule is kept only when asked «запомни правило: …» and confirmed',
}

/** What the model is told happened, so JARVIS says it truthfully. Null when nothing did. */
export function learnNote(r, lang = 'ru') {
  if (!r || r.action === 'none') return null
  const ru = lang === 'ru'
  // «Запомни …» is confirmed by voice: the candidate waits for one «да» (memoryCapture.mjs, confirmRemember).
  if (r.type === 'remember' && (r.action === 'candidate' || (r.action === 'duplicate' && r.verified === false && r.own))) {
    return ru
      ? `(Служебно, не озвучивать дословно: предложено запомнить «${r.content}». Это ещё НЕ сохранено как подтверждённое: кандидат №${r.id} ждёт подтверждения. Повтори пользователю, что именно предлагается запомнить, и спроси: «Запомнить это? Скажите да или нет.» Не говори, что запомнил.)`
      : `(System note, not to be read out verbatim: proposed to remember "${r.content}". NOT saved as confirmed yet: candidate #${r.id} waits for confirmation. Repeat what would be remembered and ask "Shall I remember this? Say yes or no." Do not say you remembered it.)`
  }
  const say = {
    candidate: ru
      ? `сохранено как кандидат №${r.id}${r.question ? ` (ответ на вопрос «${r.question}»: «${r.content}»)` : ''}${r.relatedId ? `, уточняет запись №${r.relatedId}` : ''}. Это ещё НЕ подтверждённое знание: подтверждённым оно станет, когда пользователь проверит его в терминале (node scripts/kb.mjs review). Скажи об этом одной фразой, команду не зачитывай.`
      : `saved as candidate #${r.id}${r.question ? ` (answer to "${r.question}": "${r.content}")` : ''}${r.relatedId ? `, refining record #${r.relatedId}` : ''}. It is NOT confirmed knowledge yet: it becomes confirmed once the user reviews it in a terminal (node scripts/kb.mjs review). Say so in one sentence, without reading out the command.`,
    duplicate:
      r.verified === false
        ? ru
          ? `такая запись уже есть (№${r.id}), но она НЕ подтверждена; новая не создана. Скажи, что это уже ждёт подтверждения, и не говори, что запомнено.`
          : `this is already waiting as an unconfirmed record (#${r.id}); nothing new was saved. Say it awaits confirmation; do not say it is remembered.`
        : ru ? `такая запись уже есть (№${r.id}), новая не создана. Скажи, что это уже запомнено.` : `this is already stored (#${r.id}); nothing new was saved. Say it is already remembered.`,
    conflict: ru
      ? `сохранено как кандидат №${r.id}, но он ${r.relation === 'refines' ? 'уточняет' : 'противоречит'} записи №${r.relatedId}${r.relatedVerified ? ' (подтверждённой)' : ''}. Ни одна не изменена, прежнее значение пока действует; если пользователь подтвердит новое, прежнее будет заменено (останется в истории). Решить, какая верна, должен пользователь в терминале (node scripts/kb.mjs review). Скажи об этом коротко, команду не зачитывай.`
      : `saved as candidate #${r.id}, but it ${r.relation === 'refines' ? 'refines' : 'contradicts'} record #${r.relatedId}${r.relatedVerified ? ' (confirmed)' : ''}. Neither was changed and the old value still holds; if the user confirms the new one, it replaces the old (kept in history). The user decides which is right in a terminal (node scripts/kb.mjs review). Say so briefly, without reading out the command.`,
    forget: ru
      ? `удалять голосом нельзя. ${r.matches?.length ? `Подходящие записи: ${r.matches.map((i) => `№${i}`).join(', ')}.` : 'Подходящих записей не найдено.'} Удалить можно в терминале: node scripts/kb.mjs delete <номер>. Скажи об этом коротко, команду не зачитывай.`
      : `nothing is deleted by voice. ${r.matches?.length ? `Matching records: ${r.matches.map((i) => `#${i}`).join(', ')}.` : 'No matching record.'} Deleting is done in a terminal. Say so briefly, without reading out a command.`,
    incomplete: ru
      ? `поправка${r.content ? ` «${r.content}»` : ''} НЕ сохранена: ${INCOMPLETE_RU[r.reason] ?? INCOMPLETE_RU['no-context']}. Скажи об этом одной фразой и попроси повторить полным предложением, например «Нет, правильно: <о чём> <значение>». Не говори, что запомнил или принял.`
      : `the correction${r.content ? ` "${r.content}"` : ''} was NOT saved: ${INCOMPLETE_EN[r.reason] ?? INCOMPLETE_EN['no-context']}. Say so in one sentence and ask for the whole sentence, e.g. "No, the right answer: <what> <value>". Do not say you remembered or accepted it.`,
    refused: ru
      ? `не сохранено (${r.reason === 'secret' ? 'похоже на пароль или ключ — такое не хранится' : r.reason === 'queue-full' ? 'слишком много неразобранных кандидатов' : 'не удалось сохранить'}). Скажи об этом коротко.`
      : `not saved (${r.reason === 'secret' ? 'it looks like a password or key, which is never stored' : r.reason === 'queue-full' ? 'too many candidates waiting for review' : 'could not be saved'}). Say so briefly.`,
  }[r.action]
  return ru ? `(Служебно, не озвучивать дословно: ${say})` : `(System note, not to be read out verbatim: ${say})`
}
