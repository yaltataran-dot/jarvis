/**
 * Words to stems, for finding a memory when the question is put differently.
 *
 * Still no vectors (see knowledge.mjs for why). What a full-text index alone
 * misses is the same words in another form and another order — «перезапускать
 * сервисы» against «можно перезапустить сервис?» — and that much a crude stem
 * catches: the start of each content word, matched as a prefix. Small words
 * that carry no topic are dropped. A synonym («нравится» for «люблю») is still
 * a different word, and is still not found; the tests pin that down.
 *
 * Kept free of imports beyond knowledge.mjs's normaliser so it can be tested alone.
 */
import { questionKey } from './knowledge.mjs'

/**
 * Words that say nothing about the topic. «не» and «нет» are deliberately not
 * here: for an exact answer they are the whole difference, and for a recall
 * they keep the opposite rule from looking twice as relevant.
 */
const STOP = new Set(
  (
    'а и или но да же ли бы то это этот эта эти тот та те так как какой какая какое какие каким что чтобы кто где когда куда зачем почему ' +
    'я мне меня мой моя моё мое мои моего моей моих ты тебе тебя твой твоего твоей вы вам вас ваш вашего вашей ваши мы нам нас наш нашего нашей наши наших свой своего своей свои он она они его её ее их ему ей им ' +
    'в во на по к ко с со у о об от до из за для при про над под без через между ' +
    'есть был была было были будет быть можно нужно надо ещё еще уже вот там тут здесь все всё весь очень просто скажи расскажи напомни ' +
    'the a an and or but is are was were be to of in on at for with what which who how do does did can could should would my your i you we it this that'
  ).split(' '),
)

const MAX_STEMS = 12

/** The stem of one word: short words whole, longer ones cut to their first five letters (four for a five-letter word). */
export function stemOf(word) {
  if (word.length <= 4) return word
  if (word.length === 5) return word.slice(0, 4)
  return word.slice(0, 5)
}

/** The content stems of a text, in order, without repeats. */
export function stems(text) {
  const out = []
  for (const w of questionKey(text).split(' ')) {
    if (!w || STOP.has(w) || (w.length < 3 && !/\d/.test(w))) continue
    const s = stemOf(w)
    if (!out.includes(s)) out.push(s)
    if (out.length >= MAX_STEMS) break
  }
  return out
}

/** Any of the stems, each as a quoted prefix: safe to hand to FTS5 whatever was said. Null when there are none. */
export function stemQuery(list) {
  if (!list.length) return null
  return list.map((s) => `"${s.replace(/"/g, '')}"*`).join(' OR ')
}

/**
 * The share of `wanted` stems that start some word of `text`, 0..1. This is
 * what decides relevance; the index only narrows the candidates.
 */
export function overlap(wanted, text) {
  if (!wanted.length) return 0
  const words = questionKey(text).split(' ').filter(Boolean)
  let hit = 0
  for (const s of wanted) if (words.some((w) => w.startsWith(s))) hit++
  return hit / wanted.length
}

/** Words that turn a value into its opposite: kept in a value's key, though stems() drops them as too short. */
const NEGATION = new Set(['не', 'нет', 'ни', 'no', 'not', 'never'])

/**
 * What a text says, for telling «the same again» from «another value»: every content stem (no MAX_STEMS cap)
 * and every negation, sorted. The same words in another order or form are one value; one word changed —
 * «янтарный» for «синий», «не люблю» for «люблю» — is another, however much of the rest is shared.
 */
export function valueKey(text) {
  const out = new Set()
  for (const w of questionKey(text).split(' ')) {
    if (NEGATION.has(w)) out.add(w)
    else if (w && !STOP.has(w) && (w.length >= 3 || /\d/.test(w))) out.add(stemOf(w))
  }
  return [...out].sort().join(' ')
}

/**
 * Does `next` only add to `old`: every word of the old value still there, something more, and no
 * negation among what was added? «янтарный» → «янтарный с белой полосой» does; «люблю» → «не люблю» does not.
 */
export function refines(old, next) {
  const before = valueKey(old).split(' ').filter(Boolean)
  const after = valueKey(next).split(' ').filter(Boolean)
  const added = after.filter((w) => !before.includes(w))
  return before.length > 0 && before.every((w) => after.includes(w)) && added.length > 0 && !added.some((w) => NEGATION.has(w))
}

/** A case ending on the name part of «Севера-17», «Юга-3», «Западом-5»: the same object in another case. */
const NAME_ENDING = /(?:ами|ями|ом|ем|ой|ей|ам|ям|ах|ях|а|я|у|ю|е)$/u

/**
 * The objects a text names, as key → the name as said: a word with a number joined to it — «Север-17»,
 * «A5», «x86» — or, when the word is capitalised, with a space between — «Север 17», as speech-to-text
 * writes it. A bare number is a value («в 11:30», «1500»), not a name. The key ignores case and a case
 * ending, so «Севера-17» is «Север-17»; a different word or number — «Запад-5», «Север-171» — is another object.
 */
export function objectIds(text) {
  const out = new Map()
  for (const m of String(text ?? '').matchAll(/(?<![\p{L}\p{N}])(\p{L}+)([-‑–_]?|[  ])(\d+)(\p{L}?)(?![\p{L}\p{N}])/gu)) {
    const [said, word, sep, num, suffix] = m
    if (sep !== '' && sep.trim() === '' && word[0] === word[0].toLowerCase()) continue
    const w = word.toLowerCase().replace(/ё/g, 'е')
    const base = w.length > 2 ? w.replace(NAME_ENDING, '') : w
    const key = `${base}-${num}${suffix.toLowerCase().replace(/ё/g, 'е')}`
    if (!out.has(key)) out.set(key, said)
  }
  return out
}

/**
 * Can a record be about what the question asks? Not when both name objects and none is the same: a record
 * on «Север-17» says nothing about «Запад-5», however many other words the two share. When either names none,
 * the words alone decide, as before.
 */
export function sameObject(question, record) {
  const want = question instanceof Map ? question : objectIds(question)
  const has = record instanceof Map ? record : objectIds(record)
  if (!want.size || !has.size) return true
  for (const k of want.keys()) if (has.has(k)) return true
  return false
}

/** A short signature of a text for counting repeats: its stems, sorted. Same words in any order, same signature. */
export function signatureOf(text) {
  return stems(text).sort().join(' ').slice(0, 120)
}
