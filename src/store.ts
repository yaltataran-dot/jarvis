import { create } from 'zustand'
import type { Blade, Panel } from '../shared/ui'

export type Phase =
  | 'offline'   // waiting for the click that unlocks audio
  | 'boot'      // startup sequence
  | 'dormant'   // powered down, waiting for the wake word
  | 'waking'    // wake word hit, spin-up animation
  | 'listening' // capturing speech
  | 'thinking'  // model is generating
  | 'tooling'   // an MCP tool is running
  | 'speaking'  // reading the answer back

// The panel and blade shapes live with the protocol (shared/ui.ts); re-exported
// so every module that takes Panel or Blade from the store keeps working.
export type { Blade, Panel }

export type Turn = {
  id: string
  role: 'user' | 'jarvis'
  text: string
  /** A line from the system, not from him: shown in the dialog, never spoken. */
  system?: boolean
  /** Tool names invoked while producing this turn, for the HUD readout. */
  tools?: string[]
}

/**
 * An image JARVIS has put into orbit around the reactor.
 *
 * The reason this is a store record rather than something the scene owns: the
 * objects outlive the turn that created them and have to survive a re-render,
 * a phase change and a scene remount. Keeping them here means the scene stays
 * a pure function of state and JARVIS never has to ask what is already up.
 */
export type OrbitObject = {
  id: string
  /** Image URL. Everything renders: absolute disk paths and file:// route
   *  through the bridge's /file endpoint, remote http(s) through its /img
   *  proxy, and data: loads directly. The page itself never fetches a remote
   *  host — the bridge does it server-side — which is why the CSP can stay
   *  tight and why hosts that refuse to be hotlinked still work. */
  src: string
  /** Orbit radius as a fraction of the smaller viewport axis. 0.1 .. 1.2 */
  radius: number
  /** Revolutions per minute. Negative = counter-clockwise. -30 .. 30 */
  speed: number
  /** Rendered size in CSS pixels. 16 .. 400 */
  size: number
  /** Orbit plane tilt in degrees, for a 3D-ish ellipse. -80 .. 80 */
  tilt: number
  /** 0 .. 1 */
  opacity: number
  /** Starting angle in degrees, so multiple objects can be spaced out. */
  phase: number
}

/**
 * A one-shot flourish across the whole interface.
 *
 * The timestamp is the entire point. An effect is an event, not a state, but
 * it has to travel through a state store to reach the components that play it
 * — so asking for a glitch twice in a row must produce two glitches, and it
 * only does if something in the record actually changes between them.
 */
export type UiEffect = {
  kind: 'glitch' | 'pulse' | 'scan' | 'shake' | 'flash'
  /** Timestamp; a NEW value re-triggers the effect even if kind is unchanged. */
  at: number
}

/**
 * Everything JARVIS can change about his own appearance.
 *
 * All of it is an override layer: at UI_DEFAULTS every field means "carry on as
 * before", so the interface is exactly the one that existed before any of this
 * was here. Nothing in here is allowed to become load-bearing for the ordinary
 * look of the page — a demo where the reactor only appears because a command
 * turned it on is a demo that breaks on reload.
 */
export type UiState = {
  /** Overrides the phase colour everywhere when set. null = follow the phase. */
  accent: string | null
  /** Page background colour. null = the stock near-black. */
  background: string | null
  /** Per-phase colour overrides, merged over the built-in phaseColor map. */
  palette: Partial<Record<Phase, string>>
  reactor: {
    /** null = follow accent/phase. */
    color: string | null
    /** Size multiplier. 0.2 .. 3, default 1. */
    scale: number
    /** Glow/brightness multiplier. 0 .. 3, default 1. */
    intensity: number
    /** Rotation-rate multiplier. 0 .. 5, default 1. */
    spin: number
    style: 'ring' | 'sphere' | 'wire'
    visible: boolean
  }
  orbits: OrbitObject[]
  chrome: {
    systems: boolean      // the left SYSTEMS rail
    transcript: boolean   // the conversation log
    toolBadge: boolean    // the active-tool readout under the reactor
    suggestions: boolean  // the "try saying…" hint
    brand: boolean        // the J.A.R.V.I.S. wordmark + status
  }
  effect: UiEffect | null
}

export const UI_DEFAULTS: UiState = {
  accent: null, background: null, palette: {},
  reactor: { color: null, scale: 1, intensity: 1, spin: 1, style: 'ring', visible: true },
  orbits: [],
  chrome: { systems: true, transcript: true, toolBadge: true, suggestions: true, brand: true },
  effect: null,
}

/**
 * A deep-partial of UiState, minus the two fields that are not patchable:
 * orbits are addressed one at a time by id, and an effect is fired rather than
 * set — patching either through here would let a theme change silently wipe
 * whatever is in orbit.
 */
export type UiPatch = {
  accent?: string | null
  background?: string | null
  palette?: Partial<Record<Phase, string>>
  reactor?: Partial<UiState['reactor']>
  chrome?: Partial<UiState['chrome']>
}

/**
 * A fresh copy of the defaults, never the exported object itself.
 *
 * UI_DEFAULTS is exported so components can compare against "untouched", and
 * handing the live store that same object would mean one careless in-place
 * write rewrote the baseline for the rest of the page's life.
 */
function defaultUi(): UiState {
  return {
    ...UI_DEFAULTS,
    palette: { ...UI_DEFAULTS.palette },
    reactor: { ...UI_DEFAULTS.reactor },
    orbits: [],
    chrome: { ...UI_DEFAULTS.chrome },
  }
}

/**
 * Drop the keys whose value is undefined before merging a patch.
 *
 * A patch assembled field by field from optional inputs — `{ color: in.color,
 * scale: in.scale }` — carries an explicit undefined for everything the caller
 * left out, and spreading that over the current state blanks values nobody
 * mentioned. JSON.stringify quietly deletes them on the way through the socket,
 * so this only bites the dev console and any in-process caller: exactly the two
 * paths used while dressing the set, and the two where a mystery reset costs a
 * take.
 */
function defined<T extends object>(patch: T | undefined): Partial<T> {
  if (!patch) return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) out[key] = value
  }
  return out as Partial<T>
}

/**
 * Eight is a ceiling on the renderer, not on taste. Every orbiting object is
 * another texture the scene transforms each frame on top of the reactor and
 * the particle field, and past eight the frame rate visibly dips on the
 * machine this gets filmed on — which is the one place it must not.
 */
const MAX_ORBITS = 8

/**
 * The start-up checklist on the boot screen. Each step is set by the code that
 * actually does the work (App.tsx's ignite), so the screen never claims
 * something it has not checked:
 *   wait — not started    run — in progress    ok — done and verified
 *   warn — done, degraded (e.g. the browser voice instead of Piper)
 *   fail — tried and failed    na — nothing to check in this app
 */
export type BootStepState = 'wait' | 'run' | 'ok' | 'warn' | 'fail' | 'na'
export type BootStepId = 'modules' | 'system' | 'voice' | 'mic' | 'database' | 'services' | 'launch'
export type BootStep = { state: BootStepState; note?: string }

const initialBootSteps = (): Record<BootStepId, BootStep> => ({
  modules: { state: 'wait' },
  system: { state: 'wait' },
  voice: { state: 'wait' },
  mic: { state: 'wait' },
  database: { state: 'wait' },
  services: { state: 'wait' },
  launch: { state: 'wait' },
})

type State = {
  phase: Phase
  /** 0..1 mic loudness, drives the reactor pulse. */
  level: number
  /** What JARVIS is currently reading aloud or has just said. */
  caption: string
  turns: Turn[]
  activeTool: string | null
  error: string | null
  /**
   * What kind of trouble `error` is. 'fault' — something of JARVIS's own is
   * not working (the microphone, a failed start): the core shows it.
   * 'service' — a cause outside him that passes (the usage limit, the
   * network, the bridge reconnecting): the message is shown, the core carries
   * on in its phase, and nothing else stops.
   */
  errorKind: 'fault' | 'service'
  /** Why no model can answer now, as the bridge says it; null while one can. */
  modelDown: string | null
  /**
   * Whether the realtime recogniser is actually hearing (voiceSupervisor.ts).
   * The status must not say "waiting for his name" while nothing listens.
   */
  voiceHealth: 'ok' | 'recovering' | 'down'
  /**
   * The connection to the bridge (linkStatus.ts): a drop being mended is
   * shown quietly, not as an error; only a lasting outage is said plainly.
   */
  link: 'ok' | 'reconnecting' | 'down'
  /** Something worth knowing about the last reconnect, on the same quiet line. */
  linkNote: string | null
  /** The Юг-Трансфер page this tab is leaving for (the fade is up); null otherwise. */
  projectGoing: string | null
  /**
   * The control panel over his core (PanelOverlay): whether it is up, whether
   * its frame exists yet (it is made on the first open and kept, so the panel
   * keeps its place and its sign-in), the section asked for last (a new `seq`
   * each time, so the same section asked twice is sent twice) and the section
   * the panel says it is on.
   */
  panel: {
    open: boolean
    made: boolean
    target: { path: string; tab: string | null; seq: number } | null
    at: { path: string; tab: string | null } | null
    /** The panel's frame said it is up (its `ready`): commands reach it from now on. */
    ready: boolean
    /** Whether the panel is signed in, as its last `route` said; null before it said. */
    signedIn: boolean | null
  }
  /**
   * Another JARVIS — a tab activated later, his own page or the panel's
   * emblem — has the microphone (micOwner.ts); this one is not listening.
   */
  micElsewhere: boolean
  connected: string[]
  /** Name of the speech-synthesis voice in use, shown in the HUD. */
  voice: string
  /** Whether the camera is on and hands are being tracked. Store-backed rather
   *  than read off the tracker, because the indicator has to re-render. */
  gestures: boolean
  /** Set while JARVIS is taking a look, to whatever he said he was looking for.
   *  null when he is not. The camera light is on either way — this says why. */
  looking: string | null
  /** Transient status line during boot, e.g. the voice model download. */
  bootNote: string
  /** The boot screen's checklist — see BootStepState. */
  bootSteps: Record<BootStepId, BootStep>
  /** Which act of the start-up scene is showing: the splash, or the greeting
   *  screen it hands over to — see lib/bootTimeline.ts. */
  bootAct: 'splash' | 'greet'
  /** Cards currently on the display, newest last. */
  panels: Panel[]
  /** Blades currently open, newest last — which is also front-most. */
  blades: Blade[]
  /** The blade the user has pulled forward, or null for "the newest one". */
  focusedBlade: string | null
  /** A blade thrown to full screen, or null. */
  expandedBlade: string | null
  /** JARVIS's control over his own appearance. UI_DEFAULTS == the stock look. */
  ui: UiState

  setVoice: (v: string) => void
  setGestures: (on: boolean) => void
  setLooking: (why: string | null) => void
  setBootNote: (n: string) => void
  setBootStep: (id: BootStepId, state: BootStepState, note?: string) => void
  resetBootSteps: () => void
  setBootAct: (act: 'splash' | 'greet') => void
  pushPanel: (p: Panel) => void
  clearPanels: () => void
  pushBlade: (b: Blade) => void
  closeBlade: (id: string) => void
  clearBlades: () => void
  focusBlade: (id: string | null) => void
  expandBlade: (id: string | null) => void
  setPhase: (p: Phase) => void
  setLevel: (l: number) => void
  setCaption: (c: string) => void
  setActiveTool: (t: string | null) => void
  setError: (e: string | null, kind?: 'fault' | 'service') => void
  setModelDown: (why: string | null) => void
  setVoiceHealth: (h: 'ok' | 'recovering' | 'down') => void
  setLink: (l: 'ok' | 'reconnecting' | 'down') => void
  setLinkNote: (n: string | null) => void
  setProjectGoing: (url: string | null) => void
  /** Puts the panel up, at a section (and a tab of it) when one is named. */
  openPanel: (to?: { path: string; tab: string | null }) => void
  closePanel: () => void
  /** Where the panel says it is, from its own messages. */
  setPanelAt: (at: { path: string; tab: string | null } | null, signedIn?: boolean | null) => void
  /** The panel's frame said it is up. */
  setPanelReady: () => void
  setMicElsewhere: (elsewhere: boolean) => void
  setConnected: (c: string[]) => void
  pushTurn: (t: Turn) => void
  appendToLastTurn: (text: string) => void

  applyUi: (patch: UiPatch) => void
  addOrbit: (o: OrbitObject) => void
  removeOrbit: (id: string) => void
  clearOrbits: () => void
  fireEffect: (kind: UiEffect['kind']) => void
  resetUi: () => void
  clearScreen: (what: 'all' | 'panels' | 'transcript') => void
}

export const useStore = create<State>((set) => ({
  phase: 'offline',
  level: 0,
  caption: '',
  turns: [],
  activeTool: null,
  error: null,
  errorKind: 'fault',
  modelDown: null,
  voiceHealth: 'ok',
  link: 'ok',
  linkNote: null,
  projectGoing: null,
  panel: { open: false, made: false, target: null, at: null, ready: false, signedIn: null },
  micElsewhere: false,
  connected: [],
  voice: '',
  gestures: false,
  looking: null,
  panels: [],
  blades: [],
  focusedBlade: null,
  expandedBlade: null,
  bootNote: '',
  bootSteps: initialBootSteps(),
  bootAct: 'splash',
  ui: defaultUi(),

  setVoice: (voice) => set({ voice }),
  setGestures: (gestures) => set({ gestures }),
  setLooking: (looking) => set({ looking }),
  setBootNote: (bootNote) => set({ bootNote }),
  setBootStep: (id, state, note) =>
    set((s) => ({ bootSteps: { ...s.bootSteps, [id]: { state, note } } })),
  resetBootSteps: () => set({ bootSteps: initialBootSteps() }),
  setBootAct: (bootAct) => set({ bootAct }),
  // Three is as many as fits around the reactor without crowding it. Sticky
  // panels are exempt from the cull — the tool description promises they stay
  // until replaced, and a plain slice(-3) silently evicted them the moment a
  // fourth panel arrived in the same turn.
  pushPanel: (panel) =>
    set((s) => {
      const next = [...s.panels, panel]
      if (next.length <= 3) return { panels: next }
      const keep: Panel[] = []
      // Walk newest-first, keeping the newest three plus anything sticky.
      for (let i = next.length - 1; i >= 0; i--) {
        if (keep.length < 3 || next[i].hold === 'sticky') keep.unshift(next[i])
      }
      return { panels: keep }
    }),
  // Panels marked sticky survive the turn boundary; the rest clear when the
  // user speaks again.
  clearPanels: () =>
    set((s) => ({ panels: s.panels.filter((p) => p.hold === 'sticky') })),

  /**
   * Six is the ceiling, and it is about the stack reading as a stack: past
   * about six the ones at the back are a millimetre of edge each and the depth
   * stops meaning anything. The oldest falls off, which is also the one the
   * user has had longest to look at.
   */
  pushBlade: (blade) =>
    set((s) => {
      const next = [...s.blades.filter((b) => b.id !== blade.id), blade].slice(-6)
      // A new blade comes to the front. Leaving the old focus in place would
      // open something the user asked for and then hide it behind what they
      // were looking at before.
      return { blades: next, focusedBlade: blade.id }
    }),
  closeBlade: (id) =>
    set((s) => ({
      blades: s.blades.filter((b) => b.id !== id),
      focusedBlade: s.focusedBlade === id ? null : s.focusedBlade,
      expandedBlade: s.expandedBlade === id ? null : s.expandedBlade,
    })),
  // Same contract as panels: 'turn' blades go when the user speaks again,
  // 'sticky' ones stay until something replaces them.
  clearBlades: () =>
    set((s) => {
      const kept = s.blades.filter((b) => b.hold === 'sticky')
      const alive = new Set(kept.map((b) => b.id))
      return {
        blades: kept,
        focusedBlade: s.focusedBlade && alive.has(s.focusedBlade) ? s.focusedBlade : null,
        expandedBlade: s.expandedBlade && alive.has(s.expandedBlade) ? s.expandedBlade : null,
      }
    }),
  focusBlade: (focusedBlade) => set({ focusedBlade }),
  expandBlade: (expandedBlade) => set({ expandedBlade }),
  setPhase: (phase) => set({ phase }),
  setLevel: (level) => set({ level }),
  setCaption: (caption) => set({ caption }),
  setActiveTool: (activeTool) => set({ activeTool }),
  setError: (error, kind = 'fault') => set({ error, errorKind: kind }),
  setModelDown: (modelDown) => set({ modelDown }),
  setVoiceHealth: (voiceHealth) => set({ voiceHealth }),
  setLink: (link) => set({ link }),
  setLinkNote: (linkNote) => set({ linkNote }),
  setProjectGoing: (projectGoing) => set({ projectGoing }),
  openPanel: (to) =>
    set((s) => ({
      panel: {
        ...s.panel,
        open: true,
        made: true,
        target: to ? { path: to.path, tab: to.tab, seq: (s.panel.target?.seq ?? 0) + 1 } : s.panel.target,
      },
    })),
  closePanel: () => set((s) => (s.panel.open ? { panel: { ...s.panel, open: false } } : {})),
  setPanelAt: (at, signedIn) => set((s) => ({ panel: { ...s.panel, at, ...(signedIn === undefined ? {} : { signedIn }) } })),
  setPanelReady: () => set((s) => (s.panel.ready ? {} : { panel: { ...s.panel, ready: true } })),
  setMicElsewhere: (micElsewhere) => set({ micElsewhere }),
  setConnected: (connected) => set({ connected }),
  pushTurn: (turn) => set((s) => ({ turns: [...s.turns.slice(-40), turn] })),
  appendToLastTurn: (text) =>
    set((s) => {
      const turns = [...s.turns]
      const last = turns[turns.length - 1]
      if (!last || last.role !== 'jarvis') return {}
      turns[turns.length - 1] = { ...last, text: last.text + text }
      return { turns }
    }),

  // Deep on purpose. "Make the reactor red" arrives as a patch touching only
  // reactor.color, and a shallow merge would take the scale, spin and style
  // with it — one instruction silently undoing three earlier ones. Note the
  // `=== undefined` tests rather than `??`: null is a real value here (it means
  // "go back to following the phase"), and only an absent key means "leave it".
  applyUi: (patch) =>
    set((s) => ({
      ui: {
        ...s.ui,
        accent: patch.accent === undefined ? s.ui.accent : patch.accent,
        background: patch.background === undefined ? s.ui.background : patch.background,
        palette: { ...s.ui.palette, ...defined(patch.palette) },
        reactor: { ...s.ui.reactor, ...defined(patch.reactor) },
        chrome: { ...s.ui.chrome, ...defined(patch.chrome) },
      },
    })),
  // Re-issuing an object under an id that is already in orbit moves it rather
  // than stacking a second copy behind the first — that is what "put it a bit
  // further out" has to mean. Only a genuinely new id grows the list, so the
  // MAX_ORBITS cull can only ever drop the object that has been up longest.
  addOrbit: (orbit) =>
    set((s) => {
      const known = s.ui.orbits.some((o) => o.id === orbit.id)
      const next = known
        ? s.ui.orbits.map((o) => (o.id === orbit.id ? orbit : o))
        : [...s.ui.orbits, orbit]
      return { ui: { ...s.ui, orbits: next.slice(-MAX_ORBITS) } }
    }),
  removeOrbit: (id) =>
    set((s) => ({ ui: { ...s.ui, orbits: s.ui.orbits.filter((o) => o.id !== id) } })),
  clearOrbits: () => set((s) => ({ ui: { ...s.ui, orbits: [] } })),
  fireEffect: (kind) =>
    set((s) => ({ ui: { ...s.ui, effect: { kind, at: Date.now() } } })),
  resetUi: () => set({ ui: defaultUi() }),
  // An explicit order outranks the sticky flag. `hold: 'sticky'` only ever
  // meant "survive the next turn boundary"; when someone says "clear the
  // screen", a card staying up because an earlier turn asked nicely reads as
  // the interface ignoring the instruction.
  clearScreen: (what) =>
    set((s) => {
      const panels = what === 'transcript' ? s.panels : []
      const turns = what === 'panels' ? s.turns : []
      // Blades clear with the panels. "Clear the screen" said out loud means the
      // screen, and leaving a full-height article standing while the cards
      // around it vanish is the interface arguing with the instruction.
      const blades = what === 'transcript' ? s.blades : []
      const cleared = { panels, turns, blades, focusedBlade: null, expandedBlade: null }
      return what === 'all'
        ? { ...cleared, caption: '', activeTool: null }
        : cleared
    }),
}))

/**
 * Colour identity per phase — shared by the 3D scene and the 2D HUD.
 *
 * The ЮГ-ТРАНСФЕР livery: neon orange on graphite, with silver for the one
 * phase that is about reaching outward. The oranges sit close together on
 * purpose — one brand colour, not a rainbow — so the phases are told apart by
 * brightness here and by the centre indicator's motion and label (Hud.tsx),
 * never by hue alone.
 */
export const phaseColor: Record<Phase, string> = {
  offline: '#3a1d06',
  boot: '#ff7a00',
  // Waiting: the brand orange, dimmed.
  dormant: '#c2601a',
  waking: '#ffb35c',
  // Listening: full neon.
  listening: '#ff8a1c',
  // Working it out: warm amber-white.
  thinking: '#ffc878',
  // Reaching into tools: silver.
  tooling: '#dfe3e8',
  // Answering: the deepest, most saturated orange.
  speaking: '#ff6a00',
}

/**
 * What colour is the interface right now.
 *
 * The 3D scene and the 2D HUD have to answer this identically — a reactor
 * glowing one colour behind a rail glowing another is the single most obvious
 * way this comes apart on camera — so the resolution order lives here once
 * instead of being reimplemented either side of the canvas boundary. A blanket
 * accent wins over a per-phase override, which wins over the built-in map.
 */
export function accentFor(phase: Phase, ui: UiState): string {
  return ui.accent ?? ui.palette[phase] ?? phaseColor[phase]
}

// Handy while dressing the scene for camera: in the dev server you can drive
// the visuals from the console without talking, e.g.
//   __jarvis.setPhase('tooling'); __jarvis.setLevel(0.8)
//   __jarvis.applyUi({ accent: '#ff5a3c', reactor: { style: 'wire', spin: 3 } })
//   __jarvis.addOrbit({ id: 'moon', src: '/vite.svg', radius: 0.6, speed: 8,
//                       size: 90, tilt: 25, opacity: 1, phase: 0 })
//   __jarvis.fireEffect('glitch'); __jarvis.resetUi()
if (import.meta.env.DEV) {
  // Not `useStore.getState()` directly: zustand replaces the state object on
  // every set, so a captured snapshot's *actions* keep working while every
  // data field reads forever as it was at module load. `__jarvis.phase` said
  // 'offline' no matter what was on screen.
  ;(window as unknown as Record<string, unknown>).__jarvis = new Proxy(
    {} as Record<string, unknown>,
    {
      get: (_t, key) => (useStore.getState() as Record<string | symbol, unknown>)[key],
      has: (_t, key) => key in useStore.getState(),
      ownKeys: () => Reflect.ownKeys(useStore.getState()),
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    },
  )
}
