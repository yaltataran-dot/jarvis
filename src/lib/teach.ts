import { asHeard, describe, isTeachable, parseCommand, type Command } from './intents'
import { STOP_ONLY } from './stopWords'

/**
 * Teaching JARVIS a phrase: «Нет, я сказал: открой проект Юг-Трансфер».
 *
 * A phrase the catalogue did not know went to the model. The user corrects it;
 * the correction is read by the same catalogue (parseCommand) — so only a
 * command the page really has can be learned — and JARVIS offers to remember
 * that the first phrase means it. Only a «да» to THAT offer, while it is open,
 * saves anything:
 *
 *   - the offer lasts OFFER_MS and is the only thing a «да» can answer; a «да»
 *     with no offer open, a late one, or one after anything else was said is
 *     just a word and does nothing here;
 *   - «да» is a few exact phrases. «Ага», «ладно», «давай» are not it: they get
 *     one more question, and a second doubtful answer ends the offer;
 *   - «нет» does not save, but the corrected command is what the user asked
 *     for, so it is carried out; «отмена» and «стоп» end everything — nothing
 *     is saved and nothing is run;
 *   - any other phrase closes the offer and goes on its way as itself.
 *
 * A stop, a refusal or a one-word phrase is never taught (isTeachable); the
 * bridge refuses them too. This file holds the dialog only: it saves nothing
 * and runs nothing, it says what the page should do. Time is injected.
 */

/** How long an offer waits for its answer. */
export const OFFER_MS = 30_000
/** How long the phrase that went to the model stays the one a correction may be about. */
export const HEARD_MS = 90_000

export type Offer = { heard: string; corrected: string; command: Command; expiresAt: number; reasked: boolean }

/** What the page should do with the phrase. */
export type Step =
  /** Not the dialog's: route the phrase as usual. */
  | { kind: 'none' }
  /** A correction was understood: ask whether to remember it. */
  | { kind: 'offer'; say: string; offer: Offer }
  /** «Да»: save it, then carry the command out. */
  | { kind: 'save'; offer: Offer }
  /** «Нет»: do not save; carry the command out. */
  | { kind: 'decline'; offer: Offer }
  /** Not clearly an answer: ask once more. */
  | { kind: 'again'; say: string }
  /** «Отмена», or a second doubtful answer: nothing saved, nothing run. */
  | { kind: 'cancel' }

export const SAY = {
  again: 'Не расслышал. Скажите «да» или «нет».',
  cancelled: 'Хорошо, не запоминаю.',
} as const

const plain = (said: string): string =>
  said
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[.,!?;:«»"“”…()\-‐‑–—−]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:джарвис |jarvis )+/, '')
    .replace(/(?: пожалуйста| сэр| джарвис)+$/, '')

const YES = /^(?:да|да запомни|запомни|запомни это|да запомни это|да сохрани|сохрани|запоминай|да запоминай)$/
const NO = /^(?:нет|не надо|не нужно|не запоминай|нет не надо|нет не нужно|нет не запоминай|не запоминай это)$/
/** Sounds like agreement but is not the word: ask again, do not take it. */
const DOUBTFUL = /^(?:ага|угу|ок|окей|ладно|давай|конечно|хорошо|можно|пожалуй|наверное|да да|ну да|да наверное|да конечно|ну давай|ну ладно)$/

export type Answer = 'yes' | 'no' | 'cancel' | 'doubtful' | 'other'

/** What a phrase says to an open offer. */
export function classifyAnswer(said: string): Answer {
  const t = plain(said)
  if (STOP_ONLY.test(t)) return 'cancel'
  if (YES.test(t)) return 'yes'
  if (NO.test(t)) return 'no'
  if (DOUBTFUL.test(t)) return 'doubtful'
  return 'other'
}

const SAYING = '(?:я )?(?:сказал|сказала|говорил|говорила|имел в виду|имела в виду)|имелось в виду'
const REFUSAL = '(?:нет|не так|неправильно|не то|неверно)'
/** «Нет, я сказал: …», «Нет, открой …», «Я имел в виду …». Group 1 is what was meant. */
const CORRECTION = new RegExp(`^(?:${REFUSAL}(?: (?:${SAYING}))?|(?:${SAYING})) (.+)$`)

/** What a correction says was meant, or null if the phrase is not a correction. */
export function detectCorrection(said: string): string | null {
  const m = CORRECTION.exec(asHeard(said))
  return m ? m[1].trim() : null
}

export type Teach = {
  /** A phrase that went to the model: the one a correction may be about. */
  noteHeard: (said: string) => void
  /** The open offer, if it is still open. */
  pending: () => Offer | null
  /** Close anything open (a stop, a restart of the dialog). */
  reset: () => void
  step: (said: string) => Step
}

export function createTeach(o: { now?: () => number } = {}): Teach {
  const now = o.now ?? (() => Date.now())
  let heard: { text: string; at: number } | null = null
  let offer: Offer | null = null

  const open = (): Offer | null => {
    if (offer && offer.expiresAt <= now()) offer = null
    return offer
  }

  return {
    noteHeard(said) {
      heard = isTeachable(said) ? { text: said, at: now() } : null
    },
    pending: open,
    reset() {
      offer = null
      heard = null
    },
    step(said) {
      const cur = open()
      if (cur) {
        switch (classifyAnswer(said)) {
          case 'yes':
            offer = null
            return { kind: 'save', offer: cur }
          case 'no':
            offer = null
            return { kind: 'decline', offer: cur }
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
            // Anything else closes the offer: «да» later belongs to nothing.
            offer = null
        }
      }
      const meant = detectCorrection(said)
      if (!meant || !heard || now() - heard.at > HEARD_MS) return { kind: 'none' }
      const command = parseCommand(meant)
      if (!command) return { kind: 'none' }
      // «Нет, я сказал открой проект Юг-Трансфер» to a phrase that was already that: nothing to teach.
      if (asHeard(heard.text) === asHeard(meant)) return { kind: 'none' }
      const next: Offer = { heard: heard.text, corrected: meant, command, expiresAt: now() + OFFER_MS, reasked: false }
      heard = null
      offer = next
      return { kind: 'offer', say: `Понял: «${describe(command)}». Запомнить, что вы так говорите? Скажите «да» или «нет».`, offer: next }
    },
  }
}
