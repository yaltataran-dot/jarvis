import type { PanelCommand } from './intents'

/**
 * Carrying out what was asked of the control panel, and knowing it was done.
 *
 * Putting the panel up or moving it is a change of state on this page
 * (store.ts), and the frame does the rest (PanelOverlay → the panel's host.ts).
 * Until now he said «Открываю раздел …» as soon as the state was set, whether
 * or not the panel ever got there. Here each step waits for the panel itself:
 *
 *   open     the frame is up and said `ready`;
 *   section  the panel says it is on that section (and tab) — its `route`;
 *   close    the overlay is down.
 *
 * A step that is not confirmed in time stops the rest, and what he says is
 * what actually happened. The same steps come from his own phrases
 * (parsePanelSequence) and from the model's tool (bridge controlPanel.mjs).
 */

export type PanelView = {
  open: boolean
  ready: boolean
  at: { path: string; tab: string | null } | null
  signedIn: boolean | null
}

export type PanelStep = Exclude<PanelCommand, { kind: 'list' }>

export type StepResult =
  | { kind: 'open'; ok: boolean; already: boolean; why?: 'timeout' }
  | { kind: 'close'; ok: boolean; already: boolean; why?: 'timeout' }
  | { kind: 'section'; ok: boolean; path: string; title: string; tab: string | null; tabTitle: string | null; why?: 'timeout' | 'signin' }

export type PanelIo = {
  view: () => PanelView
  open: (to?: { path: string; tab: string | null }) => void
  close: () => void
  /** Resolves true once `ok` holds of the panel, false after `ms`. */
  waitFor: (ok: (v: PanelView) => boolean, ms: number) => Promise<boolean>
  /** A pause on screen, so a section opened on the way back to the core is seen. */
  pause: (ms: number) => Promise<void>
}

/** How long the panel has: the first open loads the frame; a move inside it is quick. */
export const OPEN_WAIT_MS = 12_000
export const MOVE_WAIT_MS = 6_000
export const CLOSE_WAIT_MS = 1_500
/** A section opened and then closed in one request stays up this long first. */
export const LOOK_MS = 2_500

/** On that section (and tab), as the panel said — once it knows whether it is signed in, or the sign-in form could still come up. */
const there = (v: PanelView, path: string, tab: string | null) =>
  v.open && v.ready && v.signedIn !== null && v.at?.path === path && (tab === null || v.at.tab === tab)

/** Runs the steps in order; stops at the first that the panel does not confirm. */
export async function drivePanel(steps: readonly PanelStep[], io: PanelIo): Promise<StepResult[]> {
  const done: StepResult[] = []
  for (let i = 0; i < steps.length; i++) {
    const c = steps[i]
    if (c.kind === 'open') {
      const v = io.view()
      const already = v.open && v.ready
      io.open()
      const ok = already || (await io.waitFor((x) => x.open && x.ready, OPEN_WAIT_MS))
      done.push({ kind: 'open', ok, already, ...(ok ? {} : { why: 'timeout' as const }) })
    } else if (c.kind === 'section') {
      io.open({ path: c.path, tab: c.tab })
      const ok = await io.waitFor((x) => there(x, c.path, c.tab), io.view().ready ? MOVE_WAIT_MS : OPEN_WAIT_MS)
      // The panel moved, but shows its sign-in form: the section is not open for him, and he does not sign in for the user.
      const signin = ok && io.view().signedIn === false
      done.push({ kind: 'section', ok: ok && !signin, path: c.path, title: c.title, tab: c.tab, tabTitle: c.tabTitle, ...(!ok ? { why: 'timeout' as const } : signin ? { why: 'signin' as const } : {}) })
      if (signin) break
    } else {
      const already = !io.view().open
      if (!already && done.at(-1)?.kind === 'section') await io.pause(LOOK_MS)
      io.close()
      const ok = already || (await io.waitFor((x) => !x.open, CLOSE_WAIT_MS))
      done.push({ kind: 'close', ok, already, ...(ok ? {} : { why: 'timeout' as const }) })
    }
    if (!done.at(-1)!.ok) break
  }
  return done
}

const where = (r: { title: string; tabTitle: string | null }) => (r.tabTitle ? `«${r.tabTitle}» в разделе «${r.title}»` : `раздел «${r.title}»`)

/** What he says about it: what was done, and the first thing that was not — never more than happened. */
export function sayDriven(results: readonly StepResult[], asked: number): string {
  const said: string[] = []
  for (const r of results) {
    if (r.kind === 'open') said.push(r.ok ? (r.already ? 'Панель управления уже открыта.' : 'Панель управления открыта.') : 'Панель управления не ответила, она не открылась.')
    else if (r.kind === 'close') said.push(r.ok ? (r.already ? 'Панель управления уже закрыта.' : 'Вернулся к ядру.') : 'Не удалось закрыть панель.')
    else if (r.ok) said.push(`Открыл ${where(r)}.`)
    else if (r.why === 'signin') said.push(`Панель перешла в ${where(r)}, но просит войти. Войдите в панель, я за вас не вхожу.`)
    else said.push(`Панель не подтвердила переход в ${where(r)}.`)
  }
  // An «open» followed by more steps is not said on its own: «Открыл …» or «Вернулся к ядру» covers it.
  const lines = results.length > 1 && results[0].kind === 'open' && results[0].ok ? said.slice(1) : said
  if (results.length < asked) lines.push('Остальное не выполнял.')
  return lines.join(' ')
}
