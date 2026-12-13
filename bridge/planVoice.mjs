/**
 * Sub-stage 5.8: the owner's spoken control of plans and graphs. The decisions are code, not the model:
 * a plan starts only on the explicit phrase («запускай план»), only after the offer was fully played, only with the
 * hub's one-time token, once. The model never gets a tool that approves; this module sits in front of it (like voiceApproval).
 * Only the production site's owner voice is `allowed`; everything else gets null (the turn goes on as usual).
 */
import { randomInt } from 'node:crypto'
import { WEAK_YES_REPLY, runCode, graphNotice, graphStatus, planDetails, planIntent, planOffer } from './planSpeech.mjs'

const TTL_MS = 10 * 60_000
const NO_OFFER = 'Сейчас нет плана, ожидающего вашего решения.'
const UNAVAILABLE = 'Хаб заданий сейчас недоступен. Повторите чуть позже.'

export function createPlanVoice({ call, allowed = false, now = Date.now, otherOffer = () => false, random = () => randomInt(10, 100) } = {}) {
  // Guessing is limited across offers, not per offer: a fresh «озвучь план» does not give a fresh set of tries.
  let strikes = 0, lockedUntil = 0
  const presented = []
  const locked = () => lockedUntil > now()
  let offer = null // { id, token, expiresAt, plan, code, wrong }
  let tracked = null // the graph the owner is following: { id }
  const fresh = () => { if (offer && offer.expiresAt <= now()) offer = null; return offer }

  /** Asks the hub for a one-time offer for the owner's checked plan; returns the sentence to say. */
  async function present(planId) {
    if (!allowed || !call) return null
    if (locked()) return { say: 'Запуск планов голосом временно заблокирован после неверных номеров. Попробуйте позже или запустите план в панели.' }
    while (presented.length && presented[0] <= now() - 10 * 60_000) presented.shift()
    if (presented.length >= 6) return { say: 'Слишком много повторов предложения. Подождите несколько минут.' }
    presented.push(now())
    const r = await call('POST', '/api/plans/voice-offer', planId ? { id: planId } : {})
    if (!r.ok) return { say: UNAVAILABLE }
    if (r.body?.reason === 'missing') return { say: NO_OFFER }
    if (r.body?.reason === 'ambiguous') return { say: 'Есть несколько планов, ожидающих решения. Скажите, какой именно: например, самый последний.' }
    const { id, token, expiresAt, nodes, unverifiable } = r.body ?? {}
    if (typeof id !== 'string' || typeof token !== 'string') return { say: UNAVAILABLE }
    offer = { id, token, expiresAt: Date.parse(expiresAt) || now() + TTL_MS, plan: { nodes: nodes ?? [] }, unverified: Number(unverifiable?.count) || 0, code: random(), wrong: 0 }
    return { say: planOffer(offer.plan, offer.code, offer.unverified), offer: { id } }
  }

  /**
   * Starting needs the number from the spoken offer: the page's playback ack proves nothing about a person hearing it,
   * a number said back does. Three wrong numbers close the offer.
   */
  async function decide(decision, utterance = '') {
    const o = fresh()
    if (!o) return { say: NO_OFFER }
    if (decision === 'approve' && locked()) return { say: 'Запуск голосом временно заблокирован. Попробуйте позже.' }
    if (decision === 'approve') {
      const said = runCode(utterance)
      if (said === null) return { say: `Назовите номер из предложения: «запускай план» и номер.` }
      if (said !== o.code) {
        if (++strikes >= 5) { lockedUntil = now() + 10 * 60_000; strikes = 0; offer = null; return { say: 'Номер не совпал несколько раз. Запуск голосом заблокирован на десять минут.' } }
        if (++o.wrong >= 3) { offer = null; return { say: 'Номер не совпал три раза. Предложение закрыто — попросите озвучить план заново.' } }
        return { say: 'Номер не совпал. Послушайте план ещё раз: скажите «озвучь план».' }
      }
    }
    offer = null // one decision per offer, whatever the hub says (a replay cannot start anything twice)
    const r = await call('POST', '/api/plans/voice-decision', { id: o.id, token: o.token, decision })
    if (!r.ok && (r.status === 0 || r.status >= 500)) {
      // The answer was lost: the plan may or may not have started. The hub approves idempotently (a replay returns the same graph),
      // so keeping the offer lets the owner repeat the phrase without any risk of a second start.
      // only if no newer offer was made meanwhile (its number is the one the owner heard last)
      if (offer === null) offer = o
      // The command is never spoken whole, number included: heard back through the microphone it would be an approval.
      return { say: `Связь прервалась, я не уверен, что план запустился. Повторите свою команду запуска, номер ${(offer ?? o).code} — второй копии не будет.` }
    }
    if (!r.ok) return { say: r.status === 409 ? 'Предложение устарело. Попросите составить план заново.' : UNAVAILABLE }
    if (decision === 'reject') return { say: 'Хорошо, план отменён.' }
    const graphId = r.body?.graph?.id ?? r.body?.graphId
    if (graphId) tracked = { id: graphId }
    return { say: r.body?.replay ? 'Этот план уже запущен.' : 'План запущен. Сообщу, когда всё будет готово.' }
  }

  async function control(action) {
    if (!tracked) return { say: 'Нет плана в работе.' }
    if (action === 'status') {
      const r = await call('GET', `/api/graphs/${tracked.id}`)
      return { say: r.ok ? graphStatus(r.body) : UNAVAILABLE }
    }
    const r = await call('POST', `/api/graphs/${tracked.id}/${action}`, {})
    if (!r.ok) return { say: r.status === 404 || r.status === 410 ? 'Этот план уже не отслеживается.' : r.status === 409 ? 'Сейчас так сделать нельзя.' : UNAVAILABLE }
    return { say: { pause: 'План приостановлен.', resume: 'Продолжаю выполнение.', cancel: 'Отменяю план.', urgent: 'Поставил план вперёд очереди.' }[action] }
  }

  /** One utterance. null = not about plans, the normal turn goes on. */
  async function handle(utterance) {
    if (!allowed || !call) return null
    const intent = planIntent(utterance)
    if (!intent) return null
    const o = fresh()
    try {
      switch (intent) {
        case 'present': return await present()
        case 'run': return await decide('approve', utterance)
        case 'weak-yes': return o ? { say: WEAK_YES_REPLY } : null // a bare «да» without an offer is for the normal turn
        case 'reject':
          if (!o) return null
          // a bare «нет» with a mail question open too is ambiguous: ask, never guess
          if (otherOffer() && !/план/i.test(utterance)) return { say: 'Сейчас у меня два вопроса: про письмо и про план. Скажите «не запускай план» или «не отправляй письмо».' }
          return await decide('reject')
        case 'cancel':
          // an offer AND a running plan: only an explicit «останови выполнение» touches the running one, the bare form asks
          if (o && tracked) return /выполнени|запущен|идущ/iu.test(utterance) ? await control('cancel') : { say: 'Какой план: ожидающий запуска или уже идущий? Скажите «не запускай план» или «останови выполнение плана».' }
          return o ? await decide('reject') : tracked ? await control('cancel') : null
        case 'details': return o ? { say: planDetails({ nodes: o.plan.nodes, cost: {} }) } : null
        case 'status': case 'pause': case 'resume': case 'urgent': return tracked ? await control(intent) : null
        default: return null
      }
    } catch {
      return { say: UNAVAILABLE }
    }
  }

  /** Synchronous: would this utterance be taken by plan control right now? (a bare yes with no plan offer stays with the mail approval) */
  function wants(utterance) {
    if (!allowed || !call) return false
    const intent = planIntent(utterance)
    if (!intent) return false
    if (intent === 'run' || intent === 'present') return true
    if (intent === 'weak-yes') return Boolean(fresh()) && !otherOffer() // a bare yes goes to the mail approval when it has a question open
    if (intent === 'reject') return Boolean(fresh()) && (!otherOffer() || /план/iu.test(utterance)) // a bare no goes to the mail question when it is open
    if (intent === 'details') return Boolean(fresh())
    if (intent === 'cancel') return Boolean(fresh() || tracked)
    return Boolean(tracked)
  }

  return { present, handle, wants, handled: () => offer === null, follow: (id) => { tracked = { id } }, tracked: () => tracked?.id ?? null, notice: graphNotice }
}
