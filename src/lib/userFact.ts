import { OFFER_MS, SAY as TEACH_SAY, classifyAnswer } from './teach'

/**
 * What the user tells JARVIS about himself — his name — and keeping it past a
 * reload (bridge/userFact.mjs in the memory line; the contract is
 * tests/user-fact.contract.json, one file in both repositories).
 *
 * «Меня зовут Владимир» used to stay in the conversation only, and a reload
 * starts a new conversation (resume.ts), so the name was gone. Now the page
 * recognises the sentence, reads the name back — «Запомнить, что вас зовут
 * Владимир?» — and only an exact «да» to that open offer has the bridge write it
 * down; the bridge then sends it with every question, and «Как меня зовут?» is
 * answered from the knowledge base (knowledgeClient) with no reload able to lose
 * it.
 *
 * A save is told to the user only when the bridge says it was kept; a bridge
 * that has no such feature (an older one, the feature off) is not offered
 * anything — the sentence goes on to the model as before. Nothing here throws or
 * runs what it is given. No imports from the browser's environment.
 */

export const CONTRACT = 1
export const FACT_DEADLINE_MS = 600
export const BREAK_AFTER = 3
export const BREAK_MS = 5 * 60_000

/** The limits of a name, as the bridge keeps them (checked against the contract file). */
export const NAME_LIMITS = { min: 2, max: 60, words: 2, word: 30 } as const

/** Words that are not a name: a stop, an answer, an address, what a misheard sentence leaves behind. The bridge refuses the same. */
const NOT_A_NAME = new Set([
  'да', 'нет', 'стоп', 'хватит', 'отмена', 'отмени', 'подожди', 'тихо', 'джарвис', 'jarvis', 'сэр', 'sir', 'как', 'что', 'кто', 'это', 'так', 'не',
  'просто', 'пользователь', 'хозяин', 'босс', 'имя', 'никак', 'никто', 'ничего', 'зовут', 'меня', 'stop', 'cancel', 'yes', 'no',
])
const WORD = /^\p{L}[\p{L}'’-]*\p{L}$/u
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

const capital = (word: string): string =>
  word
    .split('-')
    .map((p) => (p ? p[0].toLocaleUpperCase('ru') + p.slice(1).toLocaleLowerCase('ru') : p))
    .join('-')

/** A name as the bridge stores it, or null when it is not one. */
export function cleanName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.normalize('NFC').replace(CONTROL, '').replace(/\s+/g, ' ').trim().replace(/[.,!?;:…]+$/u, '').trim()
  if (text.length < NAME_LIMITS.min || text.length > NAME_LIMITS.max) return null
  const words = text.split(' ')
  if (words.length > NAME_LIMITS.words) return null
  for (const w of words) {
    if (w.length > NAME_LIMITS.word || !WORD.test(w) || NOT_A_NAME.has(w.toLowerCase())) return null
  }
  return words.map(capital).join(' ')
}

/** «Меня зовут …», «моё имя …», «зови меня …» — the name that follows, or null. Questions about the name are not it. */
const SAYS_NAME = /^(?:меня зовут|мо[её] имя|зови меня|называй меня|можешь звать меня|можешь называть меня|ты можешь звать меня|ты можешь называть меня) (.+)$/
/** What may stand in front: a greeting, his name, «ну», «нет» (a correction of a name said before). */
const LEAD = /^(?:(?:привет|здравствуй|здравствуйте|добрый день|добрый вечер|доброе утро|знакомься|джарвис|ну|слушай|так|нет|не так|неправильно) )+/

/**
 * The phrase as it is read for a name: lower case and without the punctuation
 * of a sentence — but a hyphen, an apostrophe and «ё» stay, because they are
 * the name's own («Анна-Мария», «Фёдор»; the catalogue's asHeard would turn
 * the first into two words and the second into «Федор»).
 */
const forName = (said: string): string =>
  said
    .normalize('NFC')
    .toLowerCase()
    .replace(/[.,!?;:«»"“”…()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** The name a phrase tells, cleaned, or null. Said with «пожалуйста» or «сэр» at the end is the same. */
export function detectName(said: string): string | null {
  const heard = forName(said).replace(LEAD, '').replace(/ (?:пожалуйста|сэр|джарвис)$/, '')
  const m = SAYS_NAME.exec(heard)
  return m ? cleanName(m[1]) : null
}

// ---------------------------------------------------------------- the dialog

export type NameOffer = { name: string; expiresAt: number; reasked: boolean }

export type NameStep =
  | { kind: 'none' }
  | { kind: 'offer'; say: string; offer: NameOffer }
  | { kind: 'save'; name: string }
  | { kind: 'decline' }
  | { kind: 'again'; say: string }
  | { kind: 'cancel' }

export const SAY = {
  declined: 'Хорошо, не запоминаю.',
  cancelled: TEACH_SAY.cancelled,
  again: TEACH_SAY.again,
  failed: 'Запомнить не удалось.',
  saved: (name: string) => `Запомнил: вас зовут ${name}.`,
  offer: (name: string) => `Запомнить, что вас зовут ${name}? Скажите «да» или «нет».`,
} as const

/**
 * The same rule as the taught phrases (teach.ts): the offer is open for
 * OFFER_MS and is all a «да» can answer; «да» is exact; a doubtful answer is
 * asked about once more and a second ends the offer; «отмена» and «стоп» end it;
 * any other phrase closes it and goes on as itself. Time is injected.
 */
export type NameDialog = {
  pending: () => NameOffer | null
  reset: () => void
  step: (said: string) => NameStep
}

export function createNameDialog(o: { now?: () => number } = {}): NameDialog {
  const now = o.now ?? (() => Date.now())
  let offer: NameOffer | null = null
  const open = (): NameOffer | null => {
    if (offer && offer.expiresAt <= now()) offer = null
    return offer
  }
  return {
    pending: open,
    reset() {
      offer = null
    },
    step(said: string): NameStep {
      const cur = open()
      if (cur) {
        switch (classifyAnswer(said)) {
          case 'yes':
            offer = null
            return { kind: 'save', name: cur.name }
          case 'no':
            offer = null
            return { kind: 'decline' }
          case 'cancel':
            offer = null
            return { kind: 'cancel' }
          case 'doubtful':
            if (cur.reasked) {
              offer = null
              return { kind: 'cancel' }
            }
            cur.reasked = true
            cur.expiresAt = now() + OFFER_MS
            return { kind: 'again', say: SAY.again }
          default:
            offer = null
        }
      }
      const name = detectName(said)
      if (!name) return { kind: 'none' }
      offer = { name, expiresAt: now() + OFFER_MS, reasked: false }
      return { kind: 'offer', say: SAY.offer(name), offer }
    },
  }
}

// ---------------------------------------------------------------- the bridge

export type FactTrace = (step: string, info: Record<string, string | number | boolean>) => void

export type FactClient = {
  /** Whether the bridge keeps the user's facts (and is reachable): asked before offering to remember anything. */
  probe: () => Promise<boolean>
  /** The name kept, or null (none kept, or the bridge could not say). */
  get: () => Promise<string | null>
  /** Keep the name. A result only when the bridge says it was written and can be read back. */
  save: (name: string) => Promise<{ name: string; status: string } | null>
}

type Reply = { ok?: unknown; name?: unknown; status?: unknown; reason?: unknown; v?: unknown }

export function createFactClient(o: { base: string; fetcher?: typeof fetch; trace?: FactTrace; deadlineMs?: number; now?: () => number }): FactClient {
  const { base, fetcher = fetch, trace = () => {}, deadlineMs = FACT_DEADLINE_MS, now = () => Date.now() } = o
  let failures = 0
  let quietUntil = 0

  const fail = (route: string, why: string): null => {
    if (why === 'disabled' || why === 'unsupported-version' || why === 'http-404') failures = BREAK_AFTER
    else failures++
    if (failures >= BREAK_AFTER) quietUntil = now() + BREAK_MS
    trace(`fact:${route}`, { ok: false, why })
    return null
  }

  const ask = async (route: 'get' | 'save', body: Record<string, unknown>): Promise<Reply | null> => {
    if (now() < quietUntil) {
      trace(`fact:${route}`, { ok: false, why: 'quiet' })
      return null
    }
    try {
      const res = await fetcher(`${base}/user-fact/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ v: CONTRACT, ...body }),
        signal: AbortSignal.timeout(deadlineMs),
      })
      if (!res.ok) return fail(route, `http-${res.status}`)
      const r = (await res.json()) as Reply | null
      if (r === null || typeof r !== 'object' || r.v !== CONTRACT) return fail(route, 'shape')
      if (r.ok !== true) return fail(route, typeof r.reason === 'string' ? r.reason.slice(0, 30) : 'refused')
      failures = 0
      return r
    } catch (err) {
      return fail(route, err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'unreachable')
    }
  }

  return {
    async probe() {
      return (await ask('get', {})) !== null
    },
    async get() {
      const r = await ask('get', {})
      return r ? cleanName(r.name) : null
    },
    async save(name) {
      const r = await ask('save', { name })
      // Told as kept only when the reply names the very name that was sent.
      const kept = r ? cleanName(r.name) : null
      if (!r || !kept || kept !== cleanName(name) || typeof r.status !== 'string') return null
      trace('fact:save', { ok: true, status: r.status })
      return { name: kept, status: r.status }
    },
  }
}
