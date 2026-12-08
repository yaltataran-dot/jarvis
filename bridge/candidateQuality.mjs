/**
 * Is a spoken correction worth keeping as a candidate (owner TZ 07.12.2026, §6)? The live base filled with scraps:
 * «естественно все если маршрут…», «ничего не надо просто выполни команду», a stop word, a greeting. A candidate
 * costs the owner a review, so what can never become knowledge is not made one. Kept: a correction that carries a
 * value about the question it answers. Not kept (with the reason said aloud): a fragment, small talk or a stop, a
 * temporary «не сейчас», and an instruction about how JARVIS should behave — that is a rule, saved only when the
 * owner says so («запомни правило: …», read back and confirmed). Duplicates are caught before this (learn.mjs).
 * No model is called: plain words, so the same phrase always gets the same answer.
 */
import { stems } from './memoryText.mjs'

/** Words that carry nothing on their own. */
const EMPTY = new Set(['все', 'всё', 'это', 'так', 'там', 'тут', 'вот', 'ну', 'да', 'нет', 'ага', 'угу', 'ладно', 'хорошо',
  'окей', 'ок', 'понятно', 'ясно', 'естественно', 'конечно', 'просто', 'именно', 'правильно', 'верно', 'неверно', 'надо', 'нужно',
  'ничего', 'никак', 'всегда', 'никогда', 'сэр', 'джарвис', 'jarvis', 'спасибо', 'пожалуйста',
  'если', 'когда', 'что', 'как', 'чтобы', 'тоже', 'еще', 'уже', 'вообще'])
const SMALL_TALK = /^(?:(?:привет|здравствуй\p{L}*|добр\p{L}*\s+(?:утро|день|вечер|ночи)|спасибо|благодарю|пока|до\s+свидания|спокойной\s+ночи|как\s+дела|стоп|хватит|тихо|замолчи|молчи|отмена|отбой|подожди|погоди|ладно|хорошо|окей|понятно|ясно|молодец|отлично|супер)[\s,.!?]*)+$/iu
const TEMPORARY = /^(?:не\s+сейчас|потом|позже|попозже|завтра\s+(?:скажу|решим|напомню)|давай\s+потом|отложи\p{L}*)(?![\p{L}])/iu
/** How JARVIS should act, said to JARVIS: «просто выполни», «без подтверждения», «не переспрашивай». */
const BEHAVIOUR = /(?:^|\s)(?:просто\s+(?:выполн|сдела|дела|отправ)|ничего\s+не\s+надо\s+просто|без\s+(?:моего\s+|лишних\s+|всяких\s+)?подтвержд\p{L}*(?=\s*(?:$|[,.!?]|просто|сразу|если|и\s))|не\s+переспрашива|не\s+уточня|не\s+спрашива|сразу\s+(?:выполн|отправ|дела))/iu

const words = (text) => String(text ?? '').toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\d]+/gu) ?? []

/**
 * @param {string} value     the corrected value (what the owner said is right)
 * @param {string} question  the question it corrects
 * @returns {{ ok: true, why: string } | { ok: false, reason: 'small-talk' | 'temporary' | 'behaviour-rule' | 'fragment' }}
 */
export function correctionQuality(value, question = '') {
  const v = String(value ?? '').trim()
  if (!v || SMALL_TALK.test(v)) return { ok: false, reason: 'small-talk' }
  if (TEMPORARY.test(v)) return { ok: false, reason: 'temporary' }
  if (BEHAVIOUR.test(v)) return { ok: false, reason: 'behaviour-rule' }
  // A value needs a word that means something («янтарный» to «какого цвета Запад-5» is enough); «все», «да нет»,
  // «естественно» say nothing by themselves.
  const meaningful = words(v).filter((w) => !EMPTY.has(w) && (w.length >= 3 || /\d/.test(w)))
  if (!meaningful.length) return { ok: false, reason: 'fragment' }
  // A phrase of several words with one meaningful word in it is a scrap of speech («естественно всё если маршрут»);
  // a one- or two-word answer («янтарный», «тоже девяносто») is a value (codex audit 07.12.2026).
  if (words(v).length > 2 && meaningful.length < 2) return { ok: false, reason: 'fragment' }
  // And the question it corrects must say what it is about.
  if (stems(question).length < 2) return { ok: false, reason: 'fragment' }
  return { ok: true, why: `Исправление владельца к вопросу «${String(question).slice(0, 120)}»: ${v.slice(0, 160)}` }
}
