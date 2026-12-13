/**
 * Small decisions of the owner's authority that the bridge takes itself, never the model (audit 12.12.2026).
 */
import { approvalIntent } from './voiceApproval.mjs'
import { redact } from './computer.mjs'

export const TWO_QUESTIONS = 'Открыто сразу два вопроса: про письмо и про запись в памяти. Ничего не выполняю. Повторите просьбу об одном из них.'

const BARE = new Set(['да', 'yes', 'нет', 'no'])
const bare = (text) => String(text).normalize('NFKC').toLowerCase().replace(/[,!.?…]/g, ' ').replace(/\s+/g, ' ').trim()
  .replace(/^(?:джарвис|джервис|жарвис|jarvis)\s+/u, '')

/** A word that could answer either question. «Отправляй письмо» or «запомни» say which one they mean. */
export function ambiguousAnswer(text) {
  const t = bare(text)
  if (BARE.has(t)) return true
  if (/отправ|письм|запис|запомн|памят/u.test(t)) return false
  const intent = approvalIntent(text, { pending: true })
  return intent === 'accept' || intent === 'reject'
}

// +7 / 8 numbers in the usual spellings, and any long +number. Dots are left out so addresses and dates do not match.
const PHONE = /(?<![\p{L}\d])(?:(?:\+7|8|7)[\s\-()]{0,3}\d{3}[\s\-()]{0,3}\d{3}[\s\-]?\d{2}[\s\-]?\d{2}|\+\d{10,14})(?![\p{L}\d])/u

/** Why a task must not leave the bridge for a helper, or null. The words are refused, never silently rewritten. */
export function outboundRefusal(...parts) {
  const text = parts.flat().filter((p) => typeof p === 'string').join('\n')
  if (PHONE.test(text)) return 'В тексте задания есть номер телефона. Помощнику такие данные не передаю: уберите номер и повторите.'
  if (redact(text) !== text) return 'В тексте задания есть пароль, ключ или токен. Помощнику такие данные не передаю.'
  return null
}
