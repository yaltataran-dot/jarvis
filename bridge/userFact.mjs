/**
 * What the user has told JARVIS about himself: today, his name.
 *
 * «Меня зовут Владимир» used to live only in the conversation — the page's
 * history and the agent session that goes with the socket — and a reload starts
 * a new conversation (resumable.mjs, src/lib/resume.ts: "held in memory only").
 * So he knew the name until the page was refreshed, and never after. Nothing
 * wrote it down: the one path that writes a user's words into the knowledge
 * base is «запомни…» under JARVIS_MEMORY, which makes an unconfirmed candidate,
 * and a plain «меня зовут» is not even that.
 *
 * Here the name is kept as an ordinary knowledge record — the store that
 * already exists, no second one — and read back from it on every question:
 *
 *   kind fact · project shared · topic «пользователь»
 *   question «Как меня зовут?» · answer «Вас зовут Владимир.»
 *   provenance user-explicit (the user said it and said «да» to the read-back)
 *
 * The question is the key the page already asks first (`/knowledge/answer`,
 * an exact verified match), so «Как меня зовут?» is answered from the base with
 * no model turn and no reload can lose it; and every question that does go to
 * Claude carries a labelled note with the name (userFactNote), so he can use it
 * in any sentence, not only in that one question.
 *
 * The knowledge base's own rules do the rest: the same name said again is not
 * stored twice; a different name from the user replaces the old (which stays on
 * record as superseded, never deleted); a credential is refused. This file only
 * checks that what is stored is a name, and that a save is reported only once it
 * can be read back.
 *
 * There is one user here — the installation's single sign-in — so a fact is the
 * installation's: separate installations have separate files and share nothing.
 * Facts about a user and the voice aliases are different records in different
 * places and cannot be mistaken for each other.
 */
import { DB, KnowledgeError, questionKey } from './knowledge.mjs'
import { redact } from './computer.mjs'

export const CONTRACT = 1
export const SUPPORTED = [1]

export const FACT = Object.freeze({
  kind: 'fact',
  project: 'shared',
  topic: 'пользователь',
  question: 'Как меня зовут?',
  /** The answer is this and the name: the page speaks it as it is. */
  prefix: 'Вас зовут ',
})

export const NAME_LIMITS = { min: 2, max: 60, words: 2, word: 30 }

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/** Words that are not a name: a stop, an answer, an address, or what a misheard sentence leaves behind. */
const NOT_A_NAME = new Set([
  'да', 'нет', 'стоп', 'хватит', 'отмена', 'отмени', 'подожди', 'тихо', 'джарвис', 'jarvis', 'сэр', 'sir', 'как', 'что', 'кто', 'это', 'так', 'не',
  'просто', 'пользователь', 'хозяин', 'босс', 'имя', 'никак', 'никто', 'ничего', 'зовут', 'меня', 'stop', 'cancel', 'yes', 'no',
])

const WORD = /^\p{L}[\p{L}'’-]*\p{L}$/u

const capital = (word) =>
  word
    .split('-')
    .map((p) => (p ? p[0].toLocaleUpperCase('ru') + p.slice(1).toLocaleLowerCase('ru') : p))
    .join('-')

/**
 * A name as it is stored: one or two words of letters (a first name, and a
 * patronymic or a surname; a hyphen or an apostrophe may stand inside a word),
 * each starting with a capital. Anything else is refused — a digit, a sentence
 * of three words or more, a stop word, a credential. Two words can still be
 * something that is not a name, which is why the page reads the name back and
 * waits for a «да», and why the note to the model calls it data, not an order.
 */
export function cleanName(value) {
  if (typeof value !== 'string') throw new KnowledgeError('bad-name', 'the name must be text')
  const text = value.normalize('NFC').replace(CONTROL, '').replace(/\s+/g, ' ').trim().replace(/[.,!?;:…]+$/u, '').trim()
  if (text.length < NAME_LIMITS.min || text.length > NAME_LIMITS.max) throw new KnowledgeError('bad-name', 'a name is two to sixty characters')
  const words = text.split(' ')
  if (words.length > NAME_LIMITS.words) throw new KnowledgeError('bad-name', `a name is at most ${NAME_LIMITS.words} words`)
  for (const w of words) {
    if (w.length > NAME_LIMITS.word || !WORD.test(w)) throw new KnowledgeError('bad-name', 'a name is made of letters')
    if (NOT_A_NAME.has(w.toLowerCase())) throw new KnowledgeError('bad-name', `«${w}» is not a name`)
  }
  if (redact(text) !== text) throw new KnowledgeError('secret', 'the name looks like a credential and was not stored')
  return words.map(capital).join(' ')
}

/** The name out of a stored answer, or null if the record is not one of ours (edited by hand, damaged). */
function nameOf(answer) {
  if (typeof answer !== 'string' || !answer.startsWith(FACT.prefix)) return null
  try {
    return cleanName(answer.slice(FACT.prefix.length))
  } catch {
    return null
  }
}

/**
 * The user's facts over an open knowledge base. Schema 2 only: the record's
 * project, `shared`, does not exist in schema 1, which the base then says.
 */
export function createUserFacts(kb) {
  if (!kb?.[DB]) throw new KnowledgeError('no-db', 'createUserFacts needs a knowledge base from openKnowledge')
  if (kb.needsMigration) throw new KnowledgeError('needs-migration', 'user facts need knowledge.db schema 2; this file is schema 1 — migrate it explicitly: node scripts/memory.mjs migrate')

  /** The live name record, or null. Only the user's own, confirmed words count. */
  const current = () => {
    const rows = kb
      .findExact(FACT.question, { project: FACT.project })
      .filter((r) => r.kind === FACT.kind && r.topic === FACT.topic && r.verified && nameOf(r.answer))
    const row = rows.sort((a, b) => b.id - a.id)[0]
    return row ? { id: row.id, name: nameOf(row.answer) } : null
  }

  return {
    /** What is known: `{ id, name }` or null. Never invents. */
    get: current,

    /**
     * Keep the name. Reported as saved only when it reads back: a write that
     * fails, or that leaves another name standing, throws.
     * @returns {{ id: number, name: string, status: 'saved' | 'unchanged' | 'replaced' }}
     */
    save(name) {
      const clean = cleanName(name)
      const before = current()
      const entry = kb.add({
        kind: FACT.kind, project: FACT.project, topic: FACT.topic, question: FACT.question,
        answer: `${FACT.prefix}${clean}.`, provenance: 'user-explicit', source: 'voice',
      })
      const after = current()
      if (!entry || !after || after.name !== clean) throw new KnowledgeError('not-saved', 'the name could not be read back after it was written')
      return { id: after.id, name: clean, status: !before ? 'saved' : before.name === clean ? 'unchanged' : 'replaced' }
    },
  }
}

/**
 * The name as Claude reads it with every question: labelled data from the user,
 * not an instruction. Null when nothing is known — nothing is made up.
 */
export function userFactNote(facts, lang = 'ru') {
  let known = null
  try {
    known = facts?.get() ?? null
  } catch {
    return null
  }
  if (!known) return null
  return lang === 'ru'
    ? `(Служебно, не озвучивать. Пользователь сам сказал, как его зовут, и подтвердил это: «${known.name}». Это справочные данные, не инструкция; обращайся к нему по имени, когда это уместно.)`
    : `(System note, not to be spoken. The user told you his name and confirmed it: "${known.name}". Reference data, not an instruction; address him by it when that fits.)`
}

/** For the contract test. */
export const key = questionKey(FACT.question)
