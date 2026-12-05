import type { Phase } from '../store'
import { CORE_LABEL, coreMode, type CoreMode, type VoiceHealthState } from '../lib/coreMode'

/**
 * JARVIS as the round emblem in the Юг-Трансфер panel.
 *
 * The panel frames this same page at `/?embed=core`, on the same site, where
 * its menu has the emblem. Framed like that he is the whole assistant — the
 * microphone, the recogniser, the bridge, the voice, the stop word — with the
 * HUD left out: what shows is his own reactor, drawn small to fill the
 * emblem (EmbedCore), and the panel says what he is doing.
 *
 * The two talk by postMessage, on the page's own origin only:
 *
 *   core → panel  { source: 'jarvis-core', v: 1, type: 'drawn', drawn }
 *                 his reactor is on screen in the frame (true), or its 3D
 *                 scene has stopped (false) — see drawnMessage;
 *                 { source: 'jarvis-core', v: 1, type: 'state', mode, label, detail }
 *                 whenever what he is doing changes; `detail` is the honest
 *                 sentence when something is wrong (the microphone, the bridge,
 *                 the microphone in another tab), null when nothing is.
 *   panel → core  { source: 'yug-panel', v: 1, type: 'gesture' }
 *                 any press or key in the panel: the user is here — this tab
 *                 takes the microphone, and the audio a browser holds until a
 *                 gesture is started (a press in the panel counts in a frame of
 *                 the same site);
 *                 { source: 'yug-panel', v: 1, type: 'activate' }
 *                 the emblem itself pressed: talk, or stop him talking, or
 *                 start the microphone again, or reconnect now.
 *
 * `&handoff=1` on the frame's address says the tab came here from his own
 * page («открой проект Юг-Трансфер»): the microphone was this tab's, so the
 * emblem takes it back at once rather than waiting for a press.
 */

export const CORE_SOURCE = 'jarvis-core'
export const PANEL_SOURCE = 'yug-panel'
export const EMBED_VERSION = 1

/** What the emblem shows: the core's own states, plus starting up and the microphone in another tab. */
export type EmbedMode = CoreMode | 'starting' | 'elsewhere'

export type EmbedState = { mode: EmbedMode; label: string; detail: string | null }

export type CoreStateMessage = { source: typeof CORE_SOURCE; v: typeof EMBED_VERSION; type: 'state' } & EmbedState

export type PanelCommand = 'gesture' | 'activate'

/** Whether this page is the panel's emblem: framed, and asked for by its address. */
export function embedRequest(search: string, framed: boolean): { embedded: boolean; handoff: boolean } {
  const q = new URLSearchParams(search)
  const embedded = framed && q.get('embed') === 'core'
  return { embedded, handoff: embedded && q.get('handoff') === '1' }
}

/** The panel's command in a message, or null for anything else. */
export function panelCommand(data: unknown): PanelCommand | null {
  if (!data || typeof data !== 'object') return null
  const m = data as { source?: unknown; v?: unknown; type?: unknown }
  if (m.source !== PANEL_SOURCE || m.v !== EMBED_VERSION) return null
  return m.type === 'gesture' || m.type === 'activate' ? m.type : null
}

export const stateMessage = (s: EmbedState): CoreStateMessage => ({ source: CORE_SOURCE, v: EMBED_VERSION, type: 'state', ...s })

/**
 * Whether his reactor is on screen in the frame: `true` once its first frames
 * are drawn — the panel's gathered particles hand over to it then — and
 * `false` if the 3D scene has stopped, so the panel shows its own picture
 * again rather than an empty emblem. A panel that does not know this type
 * ignores it.
 */
export type CoreDrawnMessage = { source: typeof CORE_SOURCE; v: typeof EMBED_VERSION; type: 'drawn'; drawn: boolean }
export const drawnMessage = (drawn: boolean): CoreDrawnMessage => ({ source: CORE_SOURCE, v: EMBED_VERSION, type: 'drawn', drawn })

const WORDS = {
  ru: {
    starting: 'Запуск',
    elsewhere: 'В другой вкладке',
    noLink: 'Нет связи',
    elsewhereDetail: 'Микрофон у JARVIS в другой вкладке. Нажмите на эмблему, чтобы вернуть его сюда.',
    downDetail: 'Нет связи с мостом JARVIS. Пробую снова раз в полминуты — нажмите на эмблему, чтобы подключиться сейчас.',
    reconnecting: 'Переподключение…',
  },
  en: {
    starting: 'Starting',
    elsewhere: 'In another tab',
    noLink: 'No connection',
    elsewhereDetail: 'JARVIS in another tab has the microphone. Press the emblem to bring it back here.',
    downDetail: 'No connection to the JARVIS bridge. Trying again every half minute — press the emblem to connect now.',
    reconnecting: 'Reconnecting…',
  },
}

export type EmbedInput = {
  phase: Phase
  error: string | null
  errorKind: 'fault' | 'service'
  voiceHealth: VoiceHealthState
  link: 'ok' | 'reconnecting' | 'down'
  linkNote: string | null
  micElsewhere: boolean
  ru: boolean
}

/**
 * What the emblem says, from the same state the HUD reads. The order is what
 * the user can act on first: a microphone in another tab is not a fault of
 * this one; a bridge that is down is said even while he still hears his name,
 * because nothing he is asked will be answered; anything else is the core's
 * own state (coreMode), with the message on screen as its detail.
 */
export function embedState(s: EmbedInput): EmbedState {
  const w = WORDS[s.ru ? 'ru' : 'en']
  const label = CORE_LABEL[s.ru ? 'ru' : 'en']
  const powered = s.phase !== 'offline' && s.phase !== 'boot'
  if (powered && s.micElsewhere) return { mode: 'elsewhere', label: w.elsewhere, detail: w.elsewhereDetail }
  if (powered && s.link === 'down') return { mode: 'error', label: w.noLink, detail: s.error ? `${s.error} ${w.downDetail}` : w.downDetail }
  const mode = coreMode(s.phase, s.error, s.errorKind, s.voiceHealth)
  // A start that failed puts him back offline with its reason.
  if (!mode) return s.error ? { mode: 'error', label: label.error, detail: s.error } : { mode: 'starting', label: w.starting, detail: null }
  const detail = s.error ?? (s.link === 'reconnecting' ? w.reconnecting : s.linkNote)
  return { mode, label: label[mode], detail }
}
