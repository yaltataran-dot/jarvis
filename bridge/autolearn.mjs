/**
 * Learning from ordinary talk: after an exchange is over, what the USER said is read for something worth keeping
 * — a business rule, a clarification about the dispatcher's work, a lasting preference, a fact about a project —
 * and kept as a CANDIDATE through the same door as «запомни» (learn.mjs): its duplicate check, its conflict
 * check (another value of a stored fact becomes a candidate pointing at the old one, never written over it) and
 * its queue bound. Nothing here is verified: a statement made in passing is the user's claim, shown later as
 * «не подтверждено», and becomes a fact only on the user's confirmation, as for any candidate.
 *
 * What it never reads: the model's answer, a tool's result, anything the page or the bridge said. The model
 * saying a thing does not make it so. What it never keeps: a question, a request for a task, a guess, a figure
 * that changes (a price, an order's status, a balance, «сейчас», «сегодня»), a secret. Those stay in the history
 * (episodes) or are read anew from their source.
 *
 * No model is called: the reading is rules, a few microseconds, so a turn costs nothing more and nothing waits
 * for it — the work is queued behind the answer. A failure is retried a few times with a growing pause, is told
 * in the log and in status(), and never touches the history: the question was recorded as an episode before this
 * runs. A restart loses only the queue, and recover() rebuilds it from the episodes that carry no mark.
 */
import { createHash } from 'node:crypto'
import { detect, propose } from './learn.mjs'
import { classify } from './memoryCapture.mjs'
import { questionKey } from './knowledge.mjs'

const W = (alt) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])`, 'u')
const STEM = (alt) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})`, 'u')

const FILLER = /^(?:джарвис|слушай|слышишь|кстати|значит|короче|ну|так|а|и|да|ладно|вообще|в общем|имей в виду|учти|запомни)[\s,:—-]+/iu
const QUESTION_START = W('кто|что|как|где|куда|откуда|когда|почему|зачем|сколько|какой|какая|какое|какие|чей|ли|можно ли|можешь ли|ты можешь|не могли бы|не мог бы|покажи ли')
const IMPERATIVE_START = /^(?:сделай|сделайте|покажи|покажите|найди|найдите|открой|включи|выключи|скажи|расскажи|посчитай|подсчитай|запусти|проверь|отправь|создай|добавь|удали|давай|напиши|прочитай|прочти|позвони|поставь|перезапусти|выведи|дай|принеси|объясни|переведи|подготовь|составь|узнай|загляни|глянь|посмотри)(?![\p{L}])/u
const STRONG = W('всегда|никогда|впредь|в дальнейшем|по умолчанию|каждый раз|ни в коем случае')
const WEAK = W('обязательно|запрещено|нельзя|не допускается|необходимо|требуется|не разрешается|разрешается')
const HEDGE = W('может быть|возможно|наверное|наверно|вероятно|пожалуй|скорее всего|не факт|кажется|похоже|не уверен|не уверена|предполагаю|допустим|а что если|думаю что|мне кажется|вдруг')
/** A phone number in a sentence: a person's, so not ours to keep. */
const PHONE = /(?<![\d])(?:\+?[78][\s\-().]*)?(?:\(?\d{3}\)?[\s\-.]*)\d{3}[\s\-.]*\d{2}[\s\-.]*\d{2}(?![\d])/u
const SECRET = /(?:парол|токен|секрет|api[-_ ]?key|apikey|bearer|cookie|куки|сесси[яи]|sk-[a-z0-9]|ключ\s+доступ|ключом|\bключ\b)/iu
const DOMAIN = STEM('диспетчер|заказ|тариф|водител|пассажир|клиент|поездк|трансфер|комисси|маршрут|оплат|наценк|доплат|штраф|аэропорт|багаж|детск\\p{L}* кресл|перевозчик|самозанят|рейс|встреч|табличк')
const PREDICATE = STEM('работает|работают|принимает|принимают|принимаем|берет|берем|берут|составляет|составляют|равна|равен|считается|считаем|назначается|назначаем|начисляется|выплачивается|оплачивается|оплачиваем|делится|включает|включен|входит|относится|называется|означает|определяется|должен|должна|должны|не принимает|не берет|не берём|не берем|бесплатн|доплат|закрепл|обрабатыва|подтвержда|согласовыва|отправляет|отправляем|выдает|выдаем')
const PROJECT = STEM('jarvis|джарвис|юг[\\s-]*трансфер|yug[\\s-]*transfer|все\\s*заказы|vse[\\s-]*zakazy|диспетчерск\\p{L}* панел')
const PROJECT_FACT = STEM('мы используем|мы перешли|мы подключили|мы запустили|мы храним|у нас (?:стоит|работает|развернут\\p{L}*|используется|хранится|подключен\\p{L}*)|работает на|используется|развернут\\p{L}*|хранится|подключен\\p{L}* к')
/** Said to JARVIS («отвечай», «уточняй») or about «us» / «me»: a standing word needs one of these or the dispatcher's own vocabulary. */
const ADDRESSED = STEM('отвечай|говори|называй|пиши|используй|проверяй|уточняй|спрашивай|сообщай|предупреждай|напоминай|озвучивай|подтверждай|учитывай|считай|не отвечай|не говори|не пиши|не используй|не называй')
const OWNER = /^(?:мы|у нас|я|мне|нам|наш\p{L}*|в наш\p{L}*|для нас|с нами)(?![\p{L}])/u
const PREFERENCE = /^(?:мне (?:удобнее|нравится|не нравится|важно|лучше|проще)|я (?:не )?(?:люблю|привык|привыкла|хочу чтобы|хочу, чтобы)|для меня важно|мне (?:нужно|надо),? чтобы)(?![\p{L}])/u
/** A figure or a state that changes: not a fact to keep. */
const VOLATILE = [
  STEM('баланс|остаток|остатк|на счет|на счёт|сейчас|сегодня|вчера|завтра|позавчера|послезавтра|в данный момент|на данный момент|пока что|только что|текущ\\p{L}*|в этом месяце|на этой неделе'),
  /(?:№|#|номер)\s*\d{3,}/u,
  /(?:выполняется|на модерации|на продаже|в продаже|в работе)(?![\p{L}])/u,
]
/** «заказ 27504»: one order, so what is said of it is its state. «Цена заказа 3000 рублей» as a standing rule is not that. */
const ORDER_REF = /(?<![\p{L}\p{N}])заказ\p{L}*\s+(?:№\s*)?\d{3,}(?![\p{L}\p{N}]*\s*(?:руб|₽|р(?![\p{L}])))/u
const MONEY = /\d[\d\s.,]*\s*(?:₽|руб|р(?![\p{L}])|тыс|к(?![\p{L}]))/u
/** A sum that is a standing rule (a tariff, a minimum, a fine), not a price of an order. */
const STABLE_SUM = STEM('минимальн|максимальн|тариф|за километр|за км|за час|фиксирован|надбавк|доплат|штраф|комисси|процент|ставк|правило')

const norm = (s) => s.toLowerCase().replace(/ё/g, 'е')
const tidy = (s) => s.replace(/\s+/g, ' ').trim().replace(/[.!?…;,:\s]+$/u, '').trim()
const cap = (s) => (s ? s[0].toLocaleUpperCase('ru') + s.slice(1) : s)

/** The reason a sentence is not kept, or the kind of thing it is. */
function judge(sentence) {
  const s = norm(sentence)
  if (/\?\s*$/.test(s) || QUESTION_START.test(s.split(' ').slice(0, 2).join(' ')) || /^(?:ты|вы)\s+(?:можешь|можете|умеешь|умеете)/u.test(s)) return { skip: 'question' }
  if (SECRET.test(s)) return { skip: 'secret' }
  if (PHONE.test(sentence)) return { skip: 'personal' }
  if (HEDGE.test(s)) return { skip: 'guess' }
  const strong = STRONG.test(s)
  if (IMPERATIVE_START.test(s) && !strong) return { skip: 'task' }
  const stableSum = STABLE_SUM.test(s)
  if (VOLATILE.some((re) => re.test(s)) || (!stableSum && ORDER_REF.test(s)) || (MONEY.test(s) && !stableSum)) return { skip: 'volatile' }
  const domain = DOMAIN.test(s)
  if (PREFERENCE.test(s)) return { kind: 'preference' }
  if ((strong || (WEAK.test(s) && domain)) && (domain || ADDRESSED.test(s) || OWNER.test(s)) && s.split(' ').length >= 4) return { kind: 'rule' }
  if (domain && (PREDICATE.test(s) || (stableSum && /\d/.test(s)))) return { kind: 'dispatch' }
  if (PROJECT.test(s) && PROJECT_FACT.test(s)) return { kind: 'project' }
  return { skip: 'nothing' }
}

/**
 * What an utterance of the user holds that is worth a candidate.
 * @returns {{ facts: Array<{ content: string, kind: string }>, skipped: Record<string, number> }}
 */
export function extract(text) {
  const out = { facts: [], skipped: {} }
  const said = String(text ?? '').trim()
  if (!said || said.length > 600) return out
  // What «запомни …», a decision, a plan or a word about himself already gets is not read twice.
  if (detect(said) || classify(said)) {
    out.skipped.explicit = 1
    return out
  }
  for (const part of said.split(/(?<=[.!?…;])\s+|\n+/u)) {
    let t = tidy(part)
    for (let prev = ''; prev !== t; ) {
      prev = t
      t = t.replace(FILLER, '')
    }
    t = t.replace(/[\s,]+пожалуйста$/iu, '').trim()
    if (t.split(' ').length < 3 || t.length < 12 || t.length > 260) continue
    const j = judge(`${t}${/\?\s*$/.test(part) ? '?' : ''}`)
    if (j.skip) out.skipped[j.skip] = (out.skipped[j.skip] ?? 0) + 1
    else if (!out.facts.some((f) => questionKey(f.content) === questionKey(cap(t)))) out.facts.push({ content: cap(t), kind: j.kind })
  }
  return out
}

const keyOf = (project, text) => createHash('sha1').update(`${project}|${questionKey(text)}`).digest('hex').slice(0, 16)
export const autolearnSignature = (project, text) => `autolearn:${keyOf(project, text)}`
const RETRY_MS = [2_000, 10_000, 60_000]

/**
 * @param {object} o
 * @param {object} o.mem  createMemory's object.
 * @param {(line: string) => void} [o.log]
 * @param {number[]} [o.retryMs]  Pauses before each retry; its length is the number of retries.
 * @param {(fn: () => void, ms: number) => any} [o.later]  setTimeout, so a test can run it at once.
 */
export function createAutoLearner({ mem, log = () => {}, retryMs = RETRY_MS, later = (fn, ms) => setTimeout(fn, ms).unref?.() }) {
  const stats = { queued: 0, done: 0, candidates: 0, duplicates: 0, conflicts: 0, refused: 0, skipped: 0, retries: 0, failed: 0, lastError: null, lastAt: null }
  const seen = new Set()
  const inflight = new Set()
  let chain = Promise.resolve()

  const mark = (project, text, summary, detail = '') => mem.episodes.add({
    project, kind: 'status', summary, detail, signature: autolearnSignature(project, text), outcome: 'ok',
  })

  /** One fact through the door of «запомни»; true = settled, false = worth retrying. */
  function keep(project, fact, key) {
    const r = propose(mem, `запомни, что ${fact.content}`, { project, source: 'auto' })
    if (r.action === 'candidate' || r.action === 'conflict') {
      // Said saved only when it is there on reading it back.
      const back = mem.kb.get(r.id)
      if (!back || back.status !== 'active' || back.verified) throw new Error('candidate not readable after it was written')
      stats[r.action === 'conflict' ? 'conflicts' : 'candidates']++
      log(`[autolearn] ${r.action} #${r.id}${r.relatedId ? ` against #${r.relatedId}` : ''} kind=${fact.kind} project=${back.project}`)
      return { ok: true, line: `${r.action} #${r.id}` }
    }
    if (r.action === 'duplicate') {
      stats.duplicates++
      return { ok: true, line: `duplicate #${r.id}` }
    }
    if (r.action === 'refused' && r.reason === 'error') throw new Error('the base refused the write')
    stats.refused++
    log(`[autolearn] not kept (${r.reason ?? r.action}) kind=${fact.kind}`)
    return { ok: true, line: `refused ${r.reason ?? r.action}` }
  }

  function run({ project, text, handled }, attempt) {
    const key = keyOf(project, text)
    try {
      const { facts } = handled ? { facts: [] } : extract(text)
      if (!facts.length) {
        mark(project, text, 'autolearn: no extraction needed')
        seen.add(key)
        stats.skipped++
        return
      }
      const lines = facts.map((f) => keep(project, f, key).line)
      mark(project, text, `autolearn: ${lines.length} read from an exchange`, lines.join('; '))
      seen.add(key)
      stats.done++
      stats.lastAt = new Date().toISOString()
    } catch (err) {
      stats.lastError = String(err?.message ?? err).slice(0, 160)
      if (attempt < retryMs.length) {
        stats.retries++
        log(`[autolearn] failed (${stats.lastError}), retry ${attempt + 1}/${retryMs.length}`)
        return new Promise((resolve) => later(() => resolve(run({ project, text, handled }, attempt + 1)), retryMs[attempt]))
      }
      stats.failed++
      log(`[autolearn] gave up (${stats.lastError}); the exchange stays in the history and recover() will pick it up`)
    }
  }

  return {
    /**
     * Queue one finished exchange. Returns at once; the reading happens behind the answer.
     * @param {{ project: string, text: string, handled?: boolean }} x
     * @param {{ recheck?: boolean }} [options] Retention found no stored mark.
     */
    enqueue(x, { recheck = false } = {}) {
      const key = keyOf(x.project, x.text)
      if (inflight.has(key) || (!recheck && seen.has(key))) return false
      inflight.add(key)
      stats.queued++
      // The retry promise keeps the exchange in flight until the whole run settles.
      chain = chain.then(() => new Promise((ok) => setImmediate(ok))).then(() => run(x, 0)).finally(() => inflight.delete(key)).catch(() => {})
      return true
    },
    /** Resolves when everything queued so far is settled (tests; shutdown). */
    drain: () => chain.then(() => chain),
    status: () => ({ ...stats, pending: inflight.size }),
    /**
     * After a restart: the recent requests that carry no autolearn mark are read again. Safe to repeat: a
     * candidate that exists is a duplicate, and a request with nothing in it leaves nothing.
     */
    recover({ withinMs = 6 * 3600_000, limit = 200 } = {}) {
      const since = new Date(Date.now() - withinMs).toISOString()
      const marked = new Set(mem.episodes.recent({ kind: 'status', limit: 500 }).map((e) => e.signature))
      let n = 0
      for (const e of mem.episodes.recent({ kind: 'request', limit })) {
        if (e.createdAt < since) continue // Both timestamps use toISOString().
        if (marked.has(autolearnSignature(e.project, e.summary))) continue
        if (extract(e.summary).facts.length && this.enqueue({ project: e.project, text: e.summary, handled: false })) n++
      }
      if (n) log(`[autolearn] recover: ${n} exchange(s) re-read`)
      return n
    },
  }
}
