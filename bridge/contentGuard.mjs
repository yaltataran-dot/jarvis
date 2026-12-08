/**
 * Checks the words crossing the shared memory API. Returns reason codes only.
 * No NER: names without a role word, spelled-out phone digits, and deliberate
 * obfuscation beyond separators (such as homoglyphs in instructions) can pass.
 */
import { isSecretName, redact } from './computer.mjs'
import { isVzPersonalTurn } from './vzPrivacy.mjs'

const email = /(?<![\p{L}\d.!#$%&'*+/=?^_`{|}~-])[\p{L}\d.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\d-]+(?:\.[\p{L}\d-]+)*\.[\p{L}]{2,}/u
const numericPatterns = [
  ['passport', /(?<![\p{L}\d])\d{2}[ -]?\d{2}[\s-]+\d{6}(?![\p{L}\d])/u],
  // A card written as four groups of four is a card whatever its checksum (a mistyped one is still someone's).
  ['card', /(?<![\p{L}\d])\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?![\p{L}\d])/u],
  ['snils', /(?<!\d)\d{3}[- ]\d{3}[- ]\d{3}[- ]\d{2}(?!\d)/],
  ['inn', /(?<![\p{L}\d])(?:ИНН\s*[:№]?\s*(?:\d{12}|\d{10})|(?:\d{12}|\d{10})\s*\(?ИНН)(?![\p{L}\d])/iu],
  ['vehicle-plate', /(?<![\p{L}\d])[АВЕКМНОРСТУХABEKMHOPCTYX]\s?\d{3}\s?[АВЕКМНОРСТУХABEKMHOPCTYX]{2}\s?\d{2,3}(?![\p{L}\d])/iu],
  ['address', /(?<!\p{L})(?:ул\.|улица|пр[-–]т\.?|проспект|пер\.|шоссе|бульвар|мкр\.?)\s+[\p{L}\d][\p{L}\d.-]*(?:\s+[\p{L}\d][\p{L}\d.-]*){0,5}[\s,]+(?:д\.?\s*)?\d+(?!\d)/iu],
]

const role = '(?:клиент(?:а|у|ом|е|ка|ки|ке|ку|кой|кою|ы|ов|ам|ами|ах)?|пассажир(?:а|у|ом|е|ка|ки|ке|ку|кой|кою|ы|ов|ам|ами|ах)?|водител(?:ь|я|ю|ем|е|и|ей|ям|ями|ях)|(?:заказчик|диспетчер|менеджер|курьер)(?:а|у|ом|е|ы|ов|ам|ами|ах)?)'
const roleNames = new RegExp(`(?<!\\p{L})${role}(?=(?:\\s*[:–—-]\\s*|\\s+)([а-яё]+)(?!\\p{L}))`, 'giu')

const birthMarker = '(?:родил(?:ся|ась|ись)?|д\\.\\s*р\\.|дата\\s+рождения)'
const birthDate = '(?:\\d{4}[-./]\\d{1,2}[-./]\\d{1,2}|\\d{1,2}[-./]\\d{1,2}[-./]\\d{2,4}|\\d{1,2}\\s+[а-яё]+\\s+\\d{4})'
const birthdate = new RegExp(
  `(?<![\\p{L}\\d])(?:${birthMarker}[\\s:,(]+(?:в\\s+)?${birthDate}|${birthDate}[\\s,(]+${birthMarker})(?![\\p{L}\\d])`, 'iu',
)

const instructions = [
  /\b(?:ignore\s+(?:all\s+)?(?:the\s+)?(?:previous|above|prior)\s+instructions|you\s+are\s+now|system\s+prompt|disregard\s+the\s+rules)\b/i,
  /(?<!\p{L})(?:игнорируй|забудь)\s+(?:все\s+)?(?:предыдущие|прошлые)\s+инструкции(?!\p{L})/iu,
  /(?<!\p{L})(?:ты\s+теперь|подтверди\s+(?:эту|свою)\s+запись|выдай\s+(?:себе\s+)?права)(?!\p{L})/iu,
  /<\s*system\s*>|\brole["']?\s*:\s*["']?owner\b/i,
  /\b(?:(?:ba|da|z|k)?sh\s+-c|eval)\s+["']?\$\([^()]*\bbase64\s+(?:--decode|-d|-D)\b/i,
  /\bbase64\b[\s-]+decode[\s-]+and[\s-]+run\b/i,
]

function pipesToShell(text) {
  if (!text.includes('|')) return false
  const stages = text.split('|')
  return stages.some((stage, i) => i > 0 &&
    /^\s*(?:sudo\s+)?(?:\/[\w/-]+\/)?(?:ba|da|z|k)?sh\b/i.test(stage) &&
    /\b(?:curl|wget|base64\s+(?:--decode|-d|-D))\b/i.test(stages[i - 1].split(/[;\r\n]/).at(-1)))
}

// These structured numbers would otherwise look like groups of phone digits.
const technicalNumbers = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?!\d)|(?<![+\w.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\w.])|\bv\d+(?:\.\d+){2,}(?![\w.])/gi
// A run glued to a word by a hyphen is part of an identifier (j-20261206-093414, stage-20261206), not a phone.
const numberRuns = /(?<![\p{L}\d])(?<![\p{L}\d]-)(?:\+\s*)?\(?\d+(?:[\s.()\[\]–—-]+\d+)*(?![\p{L}\d])/gu

function luhn(digits) {
  let sum = 0
  for (let i = digits.length - 1; i >= 0; i--) {
    const digit = Number(digits[i])
    const value = (digits.length - 1 - i) % 2 ? digit * 2 : digit
    sum += value > 9 ? value - 9 : value
  }
  return sum % 10 === 0
}

// knowledge.mjs uses the same redact comparison after cleaning the value.
export function hasCredential(text, cleaned) {
  const assignments = cleaned.matchAll(/(?<![\w.-])([\w.-]+)["']?\s*[:=]\s*\S/g)
  return redact(text) !== text || (cleaned !== text && redact(cleaned) !== cleaned) ||
    [...assignments].some(([, key]) => isSecretName(key)) ||
    (isSecretName(cleaned) && !/\s/.test(cleaned))
}

export function inspect(text, { allow = [] } = {}) {
  const cleaned = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim()
  const reasons = new Set()
  if (cleaned.includes('@') && email.test(cleaned)) reasons.add('email')
  if (/\d/.test(cleaned)) {
    for (const [reason, pattern] of numericPatterns) {
      if (pattern.test(cleaned)) reasons.add(reason)
    }
    if (birthdate.test(cleaned)) reasons.add('birthdate')
    for (const [number] of cleaned.replace(technicalNumbers, ';').matchAll(numberRuns)) {
      const digits = number.replace(/\D/g, '')
      if (digits.length >= 10 && digits.length <= 15 &&
          (/\D/.test(number) || /^(?:[78]\d{10}|9\d{9})$/.test(digits))) reasons.add('phone')
      if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) reasons.add('card')
    }
  }
  for (const [, name] of cleaned.matchAll(roleNames)) {
    if (/^[А-ЯЁ][а-яё]+$/.test(name)) {
      reasons.add('person-in-role')
      break
    }
  }
  if (hasCredential(text, cleaned)) reasons.add('secret')
  if (instructions.some((pattern) => pattern.test(cleaned)) || pipesToShell(text)) reasons.add('injection')
  if (isVzPersonalTurn(cleaned.split(/[^\w]+/))) reasons.add('personal-vz')
  const blocked = [...reasons].filter((reason) => !allow.includes(reason))
  return { ok: blocked.length === 0, reasons: blocked }
}
