import { parseCommand } from './intents'

/**
 * «Открой проект Юг-Трансфер» — the web platform, opened in the browser.
 *
 * Before this the phrase went to the model, which took «проект» for the
 * folder its pc_* tools work in (the assistant itself) and reached for the
 * one way it has of opening a project, Explorer — refused off Windows with
 * "Проводник здесь не открывается". The platform is a web page, not a folder:
 * the page takes its own tab there, before the model or the knowledge base hears the
 * phrase, and nothing on the computer is touched.
 *
 * The platform is taken when it is named after the verb, or when its name
 * opens the phrase and the verb and «проект» follow: «Юг-Трансфер, открой
 * проект». Said that way it is the project spoken of, and the model would only
 * answer in words. The bare «открой проект» stays the model's (it may be the
 * assistant's own folder), and so does «Юг-Трансфер, открой блокнот».
 */

/**
 * Whether the phrase asks to open the Юг-Трансфер platform. What it means is
 * the catalogue's (intents.ts): the verbs, the name as it is heard and its
 * misheard forms are data there; this file keeps what is done about it.
 */
export function isOpenProject(said: string): boolean {
  return parseCommand(said)?.intent === 'open-project'
}

/** What to do about it: open the page, or say why not. */
export type OpenPlan = { kind: 'open'; url: string } | { kind: 'refuse'; say: string }

export const SAY = {
  unset: 'Адрес платформы Юг-Трансфер не настроен.',
  invalid: 'Адрес платформы Юг-Трансфер настроен неверно.',
  phone: 'Платформа Юг-Трансфер пока доступна только на компьютере, где она запущена.',
  opened: 'Открываю Юг-Трансфер.',
  /** Asked from the panel's own emblem (`/?embed=core`): there is nowhere to go. */
  here: 'Юг-Трансфер уже открыт.',
} as const

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/

/**
 * The address from the configuration, checked. Only http and https; a
 * loopback address (the platform on this computer) is not opened on a phone,
 * where it would be the phone itself. A relative address ("/yug/") is the
 * platform on the page's own site, resolved against `base` (the page's
 * address); without a base it is not an address. Only a path starting with
 * one "/" is relative: "127.0.0.1:4310", with no scheme, is a mistake, not a
 * path on the page's site.
 */
export function planOpen(raw: string | undefined, o: { mobile: boolean; base?: string }): OpenPlan {
  if (!raw) return { kind: 'refuse', say: SAY.unset }
  let url: URL
  try {
    url = /^\/(?!\/)/.test(raw) ? new URL(raw, o.base) : new URL(raw)
  } catch {
    return { kind: 'refuse', say: SAY.invalid }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { kind: 'refuse', say: SAY.invalid }
  if (o.mobile && LOOPBACK.test(url.hostname)) return { kind: 'refuse', say: SAY.phone }
  return { kind: 'open', url: url.href }
}

/** How long the screen fades to the platform's before the tab is sent there. */
export const LEAVE_MS = 900
/** The same, for a visitor who asked for less motion: the fade is not animated, so there is nothing to wait for. */
export const LEAVE_REDUCED_MS = 250

/**
 * The longest the tab waits, after the fade, for the spoken «Открываю Юг-Трансфер»
 * to end before it goes anyway: a voice that never ends must not strand the user.
 * The fade is 0.9 s and the phrase is about 2 s of audio, so without the wait the
 * tab left in the middle of the word.
 */
export const SPEECH_WAIT_MS = 5000

/** Resolves once the confirmation has been spoken (ended, or cut by a newer turn or «Стоп»), or the cap has passed — whichever comes first. */
export function whenSpoken(spoken: Promise<unknown>, capMs: number, later: (run: () => void, ms: number) => void): Promise<void> {
  return new Promise((resolve) => {
    void spoken.then(() => resolve(), () => resolve())
    later(resolve, capMs)
  })
}

/**
 * The whole command: the tab itself goes to the platform, after the fade. A
 * navigation of the current tab is no pop-up, so no browser blocks it; nothing
 * is opened in a new tab and no button is left. `later` runs the navigation
 * after the delay (a timer on the page), `nav` is the page's location.
 */
export function openProject(
  raw: string | undefined,
  o: { mobile: boolean; base?: string; reducedMotion?: boolean; nav: { assign: (url: string) => void }; later: (run: () => void, ms: number) => void },
): { result: 'refused' | 'going'; say: string; url: string | null } {
  const plan = planOpen(raw, { mobile: o.mobile, base: o.base })
  if (plan.kind === 'refuse') return { result: 'refused', say: plan.say, url: null }
  o.later(() => o.nav.assign(plan.url), o.reducedMotion ? LEAVE_REDUCED_MS : LEAVE_MS)
  return { result: 'going', say: SAY.opened, url: plan.url }
}

/** A phone or a tablet, where a loopback address is not this computer. */
export function isMobileDevice(nav: { userAgent: string; maxTouchPoints?: number; userAgentData?: { mobile?: boolean } }): boolean {
  if (nav.userAgentData?.mobile) return true
  if (/Android|iPhone|iPad|iPod|Mobi/i.test(nav.userAgent)) return true
  // iPadOS asks for desktop pages under a Mac's name, but a Mac has no touch screen.
  return /Macintosh/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1
}
