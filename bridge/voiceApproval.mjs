const AFFIRMATION = new Set(['да', 'давай', 'давайте', 'хорошо', 'согласен', 'согласна', 'разрешаю', 'подтверждаю', 'можно', 'ок', 'ладно'])
const COURTESY = new Set(['ну', 'так', 'тогда', 'теперь', 'пожалуйста', 'уже'])
const REVIEW_QUESTION = /^(?:кому (?:ты )?(?:отправишь|отправляем)|какая тема(?: письма)?|что (?:написано|будет написано) в письме)$/u
const ACTION_PATTERN = /^(?<verb>отправ(?:ь(?:те)?|ляй(?:те)?|им|ить)|выполн(?:и(?:те)?|яй(?:те)?|ить)|созда(?:й(?:те)?|вай(?:те)?|ть)|измени(?:те|ть)?|редактируй(?:те)?|удали(?:те|ть)?|сохрани(?:те|ть)?|подтверди(?:те|ть)?)$/u
const OBJECT_WORD = /^(?:это|то|его|её|ее|письм[оа]|отч[её]т[а]?|действи[ея]|поручени[ея]|отправк[уаи]|событи[ея]|встреч[уаи]|файл[а]?|документ[а]?|изменени[ея]|данные)$/u
const CANCEL = /^(?:нет|отмена|отмени(?:те)?(?:\s+(?:действие|отправку|письмо))?)$/u
const REVIEW = /^(?:что (?:нужно|надо) подтвердить|повтори(?:те)? запрос подтверждения|прочитай(?:те)? действие перед подтверждением|прочитай(?:те)? (?:письмо|подготовленное письмо)(?: перед отправкой)?|покажи(?:те)? (?:черновик(?: письма)?|письмо перед отправкой)|что (?:ждёт|ждет|ожидает) подтверждения)$/iu

const REQUEST_SEND = /^(?:(?:пожалуйста|давай|ну|тогда|теперь)\s+)*(?:отправь(?:те)?|отошли(?:те)?|пошли(?:те)?)\s+(?:(?:это|то|уже|мне|подготовленное|готовое)\s+)*(?:письмо|отчёт|отчет|его)(?:\s+(?:мне|на (?:мою |электронную )?почту|на емейл|по почте|пожалуйста))?$/iu

const STATUS = /^(?:(?:ты |вы )?(?:уже )?отправил(?:а|и)? (?:это )?(?:письмо|отчёт|отчет|его)|(?:письмо|отчёт|отчет) (?:уже )?отправлен[оа]?|(?:какой )?статус (?:отправки|письма|действия|поручения))$/iu

export function isVoiceActionStatus(raw) {
  return typeof raw === 'string' && raw.length <= 120 && STATUS.test(normalizeVoice(raw))
}

function normalizeVoice(raw) {
  return raw.normalize('NFKC').toLowerCase().replace(/[,!.?…]/g, ' ').trim()
    .replace(/\s+/g, ' ').replace(/^(?:джарвис|джервис|жарвис|jarvis)\s+/u, '')
}

export function selectedMailSubject(raw) {
  if (typeof raw !== 'string' || raw.length > 300) return null
  const match = /^(?:(?:джарвис|jarvis)[, ]+)?(?:предъяви|покажи|прочитай|повтори)\s+письмо\s+(?:с темой|по теме)\s+[«“"]?(.+?)[»”"]?[.!?]?$/iu.exec(raw.trim())
  return match?.[1]?.trim() || null
}

export function approvalIntent(raw, { pending = false } = {}) {
  if (typeof raw !== 'string' || raw.length > 120) return null
  const text = normalizeVoice(raw)
  if (REVIEW.test(text) || (pending && REVIEW_QUESTION.test(text))) return 'review'
  if (raw.includes('?')) return null
  const words = text.split(' ').filter(word => !COURTESY.has(word))
  const normalized = words.join(' ')
  if (CANCEL.test(normalized)) return 'reject'
  const negative = ['нет', 'да'].includes(words[0]) ? words.slice(1) : words
  if (negative[0] === 'не' && !negative[1]?.endsWith('ть') && (ACTION_PATTERN.test(negative[1] ?? '') || negative[1] === 'подтверждаю')
      && negative.slice(2).every(word => OBJECT_WORD.test(word))) return 'reject'

  const hasAffirmation = AFFIRMATION.has(words[0])
  while (AFFIRMATION.has(words[0])) words.shift()
  if (!words.length && hasAffirmation) return 'accept'
  const action = words.findIndex(word => ACTION_PATTERN.test(word))
  if (action >= 0 && words.every((word, index) => index === action || OBJECT_WORD.test(word))) {
    const verb = words[action]
    if (/^отправ/.test(verb)) {
      if (hasAffirmation || /^отправляй/.test(verb) || (pending && words.length === 1)) return 'send'
    } else if (pending) {
      if (/^(?:созда|измен|редактир|удали)/.test(verb)) {
        const effect = verb.startsWith('созда') ? 'create' : verb.startsWith('удали') ? 'delete' : 'edit'
        return `accept:${effect}`
      }
      return 'accept'
    }
  }
  if (hasAffirmation && words.every(word => OBJECT_WORD.test(word)))
    return words.some(word => word.startsWith('отправк')) ? 'send' : 'accept'
  if (REQUEST_SEND.test(text)
      || /^(?:(?:так|ну|тогда)\s+)?(?:подготовленное|готовое|это)\s+письмо\s+отправь(?:те)?(?:\s+пожалуйста)?$/u.test(text))
    return 'request-send'
  return null
}

/** One spoken, immutable offer per authenticated connection. No content is parsed by a model. */
export function createVoiceApproval({ call, allowed }) {
  let offer
  let presented
  let handled = false
  let working = false
  let generation = 0
  let asking = false

  return {
    wasHandled: () => handled || working,
    hasOffer: () => Boolean(offer),
    currentId: () => presented?.id,
    /** A question to the owner is open right now: read or being read, and not answered or set aside. */
    waiting: () => asking,
    presented(value) {
      if (!allowed || value?.reviewed !== true || !value.token || !value.id) return
      offer = undefined
      presented = value
      handled = false
      asking = true
      generation++
    },
    generation: () => generation,
    arm(value, expected = generation) {
      if (expected !== generation || !allowed || value?.reviewed !== true || !value.token || !value.id) return
      presented = value
      offer = value
      handled = false
      asking = true
    },
    suspend() {
      asking = false
      generation++
      offer = undefined
    },
    clear() {
      asking = false
      generation++
      offer = undefined
      presented = undefined
      handled = false
    },
    async answer(intent) {
      if (!allowed) return null
      if (working) return 'Подтверждение уже обрабатывается.'
      const requestedEffect = intent?.startsWith('accept:') ? intent.slice(7) : intent === 'send' ? 'send' : null
      const decision = intent?.startsWith('accept:') ? 'accept' : intent
      if (!offer) {
        if (handled && ['accept', 'send', 'reject'].includes(decision)) return 'Этот запрос уже обработан. Повторного действия не будет.'
        if (presented && ['accept', 'send', 'reject'].includes(decision))
          return 'Запрос не озвучен до конца или диалог сменился. Дождитесь окончания запроса либо попросите повторить его.'
        if (intent === 'send') return 'Сначала попросите прочитать письмо перед отправкой.'
        return null
      }
      if (!intent || intent === 'review') {
        asking = false
        offer = undefined
        return null
      }
      if (requestedEffect && offer.effect !== requestedEffect) return 'Сейчас ожидает подтверждения другое действие. Попросите повторить запрос подтверждения.'
      const current = offer
      asking = false
      generation++
      offer = undefined
      handled = true
      working = true
      try {
        const response = await call('POST', '/api/workflows/voice-decision',
          { id: current.id, token: current.token, decision: intent === 'reject' ? 'reject' : 'approve' })
        if (response?.ok) return intent === 'reject' ? 'Действие отменено.' : 'Подтверждение принято. Сообщу фактический результат.'
        if (response?.body?.reason === 'ambiguous') return 'Ожидают подтверждения несколько действий. Назовите нужное действие для просмотра.'
        if (response?.body?.reason === 'expired') return 'Срок подтверждения истёк. Попросите повторить запрос подтверждения.'
        if (response?.status === 409) return 'Действие изменилось или уже обработано. Для проверки попросите повторить запрос подтверждения.'
        return 'Служба поручений недоступна. Результат подтверждения неизвестен. Сначала проверьте состояние поручения.'
      } finally {
        working = false
      }
    },
    handles(intent) {
      return allowed && Boolean(offer || (presented && intent && intent !== 'review') || ((handled || working) && intent && intent !== 'review') || intent === 'send')
    },
  }
}

export function reviewText(offer) {
  if (offer.to) return `Письмо для ${offer.to}. Тема: ${offer.subject}. Текст письма: ${offer.body}. Отправить?`
  const action = { create: 'Создание', edit: 'Изменение', delete: 'Удаление', send: 'Отправка' }[offer.effect] ?? 'Действие'
  const details = Object.entries(offer.args ?? {}).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
  return `${action} в сервисе ${offer.app || 'подключённого приложения'}. ${details.join('. ')}. Выполнить?`
}

/** On a reconnect, present the action again. A new socket cannot inherit an old spoken acknowledgement. */
export function createOfferPresenter({ call, show, alive }) {
  let loaded
  let shownOffer
  let pending
  let generation = 0

  return {
    clear() { generation++; loaded = undefined; shownOffer = undefined; pending = undefined },
    /** The letter last read to the owner on this socket: «Отправь» then means exactly that one (id + token). */
    shown() { return shownOffer && shownOffer.to ? { id: shownOffer.id, token: shownOffer.token } : null },
    async present({ renew = false, details = false, restoreOnly = false, requestedEffect, subject, repeat = false } = {}) {
      if (!alive()) return { reason: 'closed' }
      if (!details && !repeat && loaded) return { shown: true }
      if (pending && !details) {
        const result = await pending
        return result.shown ? { ...result, repeated: true } : result
      }
      const version = ++generation
      const task = (async () => {
        const response = await call('POST', '/api/workflows/voice-offer', { renew, effect: requestedEffect, subject })
        if (!alive() || generation !== version) return { reason: 'closed' }
        if (!response?.ok) return { reason: response?.body?.reason ?? 'unavailable' }
        const offer = response.body
        if (!details && loaded === offer.token) return { shown: true, repeated: true }
        if (restoreOnly && !offer.alreadyAnnounced) return { reason: 'announcement-pending' }
        if (!details && !offer.to) {
          show('Есть действие, ожидающее подтверждения. Скажите: «Что нужно подтвердить?».', undefined)
          loaded = offer.token
          return { shown: true }
        }
        show(details ? reviewText(offer) : `Письмо для ${offer.to}. Тема: ${offer.subject}. Отправить?`,
          { ...offer, reviewed: true })
        loaded = offer.token
        shownOffer = offer
        return { shown: true }
      })()
      pending = task
      try { return await task } finally { if (pending === task) pending = undefined }
    },
  }
}
