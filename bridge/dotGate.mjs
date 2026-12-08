import { inspect } from './contentGuard.mjs'

const INTERNAL_DOMAIN = /(?:^|\.)(?:jarvis\.example\.invalid|example\.invalid)\.?$/i
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?!\d|\.\d)/g

export function redactDotRecord(value) {
  // Keep URL paths separate from filesystem paths.
  return String(value ?? '').split(/(\b[a-z][a-z\d+.-]*:\/\/[^\s"'«»“”‘’<>`]+)/gi).map((part, index) => {
    if (index % 2) {
      try {
        if (INTERNAL_DOMAIN.test(new URL(part).hostname)) return '‹домен›'
      } catch {}
    } else {
      part = part.replace(/(?<![\p{L}\d_./-])\/(?:root|opt|etc|var|run|srv|home|tmp)(?=\/|[^\p{L}\d_.-]|$)[^\s"'«»“”‘’<>`]*/gu, '‹путь сервера›')
    }
    return part
      .replace(/[\p{L}\d.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\d-]+(?:\.[\p{L}\d-]+)*\.[\p{L}]{2,}/gu, '‹email›')
      .replace(/(?<![\w@.-])(?:\/\/)?(?:[a-z\d-]+\.)*(?:jarvis\.example\.invalid|example\.invalid)(?![\w@-]|\.[\w-])(?::\d+)?(?:[/?#][^\s"'«»“”‘’<>`]*)?/gi, '‹домен›')
      .replace(/(?<![\d+])(?:\+7|8)(?:[\s().–—-]*\d){10}(?!\d)/g, '‹телефон›')
      .replace(IPV4, (ip) => ip.split('.').every((octet) => Number(octet) <= 255) ? '‹ip›' : ip)
      .replace(index % 2 ? /[a-z\d+_-]{32,}={0,2}/gi : /[a-z\d+/_-]{32,}={0,2}/gi, '‹скрыто›')
  }).join('')
}

const privateTerms = [
  /(?<!\p{L})(?:паспорт[а-яё]*|водительск[а-яё]*[\s-]+(?:удостоверени[а-яё]*|прав[а-яё]*))(?!\p{L})/iu,
  /\b(?:passports?|driv(?:er(?:['’]s|s)?|ing)[\s-]+licen[cs]es?)\b/i,
  /(?<!\p{L})(?:выручк[а-яё]*|прибыл[а-яё]*|марж[а-яё]*|себестоимост[а-яё]*|зарплат[а-яё]*|заработн[а-яё]*\s+плат[а-яё]*|долг(?:а|у|ом|е|и|ов|ам|ами|ах|ов[а-яё]+)?|задолженност[а-яё]*|расч[её]тн[а-яё]*\s+сч[её]т[а-яё]*|инн|банковск[а-яё]*\s+карт[а-яё]*)(?!\p{L})/iu,
  /\b(?:revenues?|profits?|margins?|cost[\s-]+(?:prices?|of\s+(?:goods(?:\s+sold)?|sales|services|production))|cogs|salar(?:y|ies|ied)|wages?|payrolls?|debts?|(?:bank|current|settlement|checking)[\s-]+accounts?|(?:bank|credit|debit|payment)[\s-]+cards?|(?:taxpayer|tax)[\s-]+(?:id(?:entification)?(?:[\s-]+numbers?)?|numbers?)|tin)\b/i,
]
const driverSettlement = /(?<!\p{L})расч[её]т[а-яё]*\s+(?:с\s+водител[а-яё]+|водител(?:ю|ям))(?!\p{L})/iu

const driverFinance = [
  [/(?<!\p{L})(?:комисси[а-яё]*|взаиморасч[её]т[а-яё]*|выплат[а-яё]*)(?!\p{L})/iu, /(?<!\p{L})водител[а-яё]+(?!\p{L})/iu],
  [/\b(?:commissions?|settlements?|payments?|payouts?)\b/i, /\bdrivers?\b/i],
]

function stringFields(value) {
  if (typeof value === 'string') return [value]
  if (value && typeof value === 'object') return Object.values(value).flatMap(stringFields)
  return []
}

export function dotVisible(item) {
  const values = stringFields(item)
  if (values.some((value) => !inspect(value).ok)) return false
  const text = values.join('\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  return !driverSettlement.test(text) && !privateTerms.some((pattern) => pattern.test(text)) &&
    !driverFinance.some(([finance, driver]) => finance.test(text) && driver.test(text))
}
