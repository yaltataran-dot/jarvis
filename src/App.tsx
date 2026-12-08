import { useEffect, useRef } from 'react'
import { Scene } from './scene/Scene'
import { Hud } from './ui/Hud'
import { ErrorBoundary } from './ui/ErrorBoundary'
import { Boot } from './ui/Boot'
import { Ignition } from './ui/Ignition'
import { Diagnostics } from './ui/Diagnostics'
import { MemoryReview } from './ui/MemoryReview'
import { VoiceWaves } from './ui/VoiceWaves'
import { EmbedCore } from './ui/EmbedCore'
import { embedRequest, panelCommand } from './ui/embed'
import { browserMicOwner, type MicOwner } from './lib/micOwner'
import { useStore } from './store'
import {
  startVoice,
  noteVoiceStart,
  NAME,
  NAME_END,
  NAME_PREFIX,
  type Voice,
  type VoiceMode,
} from './lib/voice'
import { diag as voiceDiag, type VoiceHealth } from './lib/voiceCore'
import { primeCapture } from './lib/pcmCapture'
import { createSpeaker, cycleVoice, currentVoiceName, diag as ttsDiag, onVoiceNotice, speechActive } from './lib/tts'
import { CANCEL_WORD, STOP_ONLY } from './lib/stopWords'
import * as sfx from './lib/sfx'
import * as music from './lib/music'
import * as hands from './lib/hands'
import { listenForClap } from './lib/clap'
import * as camera from './lib/camera'
import * as kokoro from './lib/kokoro'
import { BACKEND, BRIDGE_HTTP_URL, LANG, TTS_ENGINE, YUG_URL } from './config'
import { forTool, attention, checking, considering, STARTUP_GREETING } from './lib/fillers'
import { localAnswer, sayClock } from './lib/localAnswer'
import { isMobileDevice, isOpenProject, openProject, SAY as PROJECT_SAY, SPEECH_WAIT_MS, whenSpoken } from './lib/projectOpen'
import { parsePanelSequence, resolvePanelSection, type PanelCommand } from './lib/intents'
import { drivePanel, sayDriven, type PanelIo, type PanelStep, type PanelView } from './lib/panelDrive'
import { createRegistryLoader, describeSections } from './lib/panelRegistry'
import { PANEL_BASE, PanelOverlay } from './ui/PanelOverlay'
import { knownAnswer } from './lib/knowledgeClient'
import type { Command } from './lib/intents'
import { createAliasClient, type AliasClient } from './lib/voiceAlias'
import { SAY as TEACH_SAY, createTeach, type Offer, type Teach } from './lib/teach'
import { SAY as FACT_SAY, createFactClient, createNameDialog, type FactClient, type NameDialog } from './lib/userFact'
import {
  ask,
  warm,
  interrupt,
  watchServers,
  watchPanels,
  watchBlades,
  watchCapture,
  watchPanelControl,
  watchUi,
  watchConnection,
  connectedLabels,
  usingBridge,
  isConnected,
  withContext,
  asideNote,
  type Msg,
} from './lib/brain'
import { getMic, startAnalyser, micLevel, micSpectrum, micAlive, releaseMic } from './lib/audio'
import { pumpSpectrum, readOutput } from './lib/voiceSpectrum'
import { bridgeAnswered, probeCapabilities, probeModel } from './lib/capabilities'
import { ServiceError, trace, reconnectNow, watchNotices, ackNotice } from './lib/bridge'
import { createNotices } from './lib/notices'
import {
  watchLifecycle,
  planRecovery,
  recentCount,
  micPermission,
  createRecoveryGate,
  armTapOnce,
  type ShowReason,
} from './lib/lifecycle'
import { env } from './config'
import { musicReply, parseMusicCommand, parseYesNo, type MusicIntent, type MusicKind } from './lib/musicIntent'
import { runMusic } from './lib/yandexMusic'
import { createCalendarFlow, type CalendarFlow } from './lib/calendarFlow'
import { bridgeCalendar } from './lib/calendarClient'
import { createFloor, type Floor, type Turn } from './lib/floor'
import { makeVoiceSlot, type VoiceSlot } from './lib/voiceSlot'
import { routePhrase } from './lib/turnRoute'
import { createAsides, type Asides } from './lib/aside'
import { GREET_SCREEN_MS, HANDOVER_MS, SPLASH_AFTER_START_MS } from './lib/bootTimeline'
import { createLinkStatus } from './lib/linkStatus'

/** A question the network cut off: said quietly, on the reconnect's line. */
const LINK_CUT =
  LANG === 'ru'
    ? 'Ответ прервался при смене сети. Когда связь вернётся, задайте вопрос снова.'
    : 'The answer was cut off by a network change. Ask again once the connection is back.'

type Speaker = ReturnType<typeof createSpeaker>

/**
 * The conversation.
 *
 * This used to be a sequential loop — greet, await a capture, await an answer,
 * repeat — with the microphone opened and closed around each step. That shape
 * cannot be interrupted: while it is awaiting the answer, nothing is listening,
 * so there is no way for the user to get a word in.
 *
 * It is an event machine now. The voice loop runs continuously and pushes
 * events at us; every one of them is legal in every phase. Saying anything at
 * all stops him talking, and whatever you say next becomes the new turn.
 */

/** How long to wait for someone to start speaking after he wakes. Generous:
 *  people say his name and *then* think about what they wanted. */
const AWAIT_SPEECH_MS = 14000

/** After an answer, how long the mic stays open for a follow-up before he
 *  drops back to standby. Long enough that you don't have to say the name
 *  again to continue a thought. */
const FOLLOW_UP_MS = 11000

/**
 * How long a question the bridge sorted as slow — a lookup ('medium') or one
 * to think through ('high') — may go without a word before a short fixed line
 * is said. Measured on the bridge, an answer on 'low' starts in about 1.4–3 s;
 * these start in 4–13 s. A quick medium answer still beats the line.
 */
/**
 * The usage limit, as he says it. In full the first time — with the time it
 * lifts, in words, when the bridge knows it — and briefly after that. Claude
 * is written as it is said, for the synthesiser.
 */
function limitLine(resetAt: string | null, first: boolean): string {
  if (LANG !== 'ru') {
    if (!first) return 'The limit has not lifted yet.'
    return resetAt ? `The Claude usage limit is reached. It lifts at ${resetAt}.` : 'The Claude usage limit is reached. Try again a little later.'
  }
  if (!first) return 'Лимит ещё не восстановился, сэр.'
  const m = resetAt ? /^(\d{1,2}):(\d{2})$/.exec(resetAt) : null
  return m
    ? `Лимит запросов Клода исчерпан. Он восстановится в ${sayClock(Number(m[1]), Number(m[2]))}.`
    : 'Лимит запросов Клода исчерпан. Попробуйте чуть позже.'
}

const EARLY_WORD_MS = 1200
const EARLY_WORD_HIGH_MS = 700

/** How long a music question ("Какую песню включить?", "Включить?") waits for its answer. */
const MUSIC_ANSWER_MS = 30000

/** How long after a music command bare "продолжи", "дальше" still mean the music. */
const MUSIC_CONTEXT_MS = 30 * 60_000

/** A music question he has asked, and what its answer will mean. */
type MusicQuestion =
  /** "Какую песню / какой плейлист включить?" — the answer is the name. */
  | { ask: 'what'; kind: MusicKind; play: boolean }
  /** "Нашёл … . Включить?" — a yes runs `then`. */
  | { ask: 'confirm'; then: MusicIntent }
  /** "Нашёл несколько плейлистов: …" — the answer picks one. */
  | { ask: 'which'; options: string[] }

/** crypto.randomUUID needs a secure context, which a LAN address over plain
 *  http is not. Not worth failing a whole turn over an id. */
const newId = () =>
  globalThis.crypto?.randomUUID?.() ??
  `id${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/** Asks the recovery effect to restart the microphone on the next touch of the page. */
const MIC_TAP = 'jarvis:mic-tap'
const requestMicTap = () => window.dispatchEvent(new Event(MIC_TAP))
/** Said while the recogniser is coming up, and only until it has. */
const NOT_READY = LANG === 'ru'
  ? 'Распознавание речи ещё не запустилось — начало фразы может не дойти.'
  : 'Speech recognition has not started yet — the start of what you say may be lost.'
const clearNotReady = () => {
  if (useStore.getState().error === NOT_READY) useStore.getState().setError(null)
}
/**
 * A touch that reached him another way — a press in the panel around the
 * emblem (embed.ts) — counts as the touch the recovery effect is waiting for.
 */
const MIC_TAP_NOW = 'jarvis:mic-tap-now'

/**
 * The round emblem in the Юг-Трансфер panel (`/?embed=core`, embed.ts): the
 * same assistant without the HUD, started without a click — the panel has no
 * ignition screen — and driven by the panel's presses instead of keys.
 */
const { embedded: EMBEDDED, handoff: HANDOFF } = embedRequest(location.search, window.parent !== window)

/** The same mishearings voice.ts accepts for the wake word — otherwise a turn
 *  that woke him as "travis" gets that word sent on to the model as a question. */
/** A bare vocative — "Jarvis", "эй, Джарвис" — with nothing asked. */
const BARE_NAME = new RegExp(`^(?:${NAME_PREFIX}[\\s,]*)?${NAME}[\\s,.!?]*$`, 'iu')
/** A leading vocative on a real command: "Джарвис, какая погода". */
const LEADING_NAME = new RegExp(
  `^(?:${NAME_PREFIX}[\\s,]*)?${NAME}${NAME_END}[\\s,.:!?-]*`,
  'iu',
)

/** How often the page asks whether a model can answer. No model request: the bridge's own health. */
const MODEL_PROBE_MS = 20_000

/** After the link is back, how many more times a bridge that did not answer is asked, and how far apart. */
const LINK_PROBE_ROUNDS = 3
const LINK_PROBE_PAUSE_MS = 3000
/** The start-up checklist when no voice was reported. With a bridge the browser's voice does not stand in. */
const NO_VOICE_STEP = BACKEND === 'bridge' ? 'ТОЛЬКО ТЕКСТ' : 'СИСТ. ГОЛОС'

/** The control panel's registry (panelRegistry.ts): read at start-up, kept, read again if that failed. */
const PANEL_REGISTRY = createRegistryLoader(EMBEDDED ? null : PANEL_BASE)
if (!EMBEDDED && PANEL_BASE) void PANEL_REGISTRY.load()

/** What he says about the panel beyond what panelDrive.ts says of its steps. */
const PANEL_SAY = {
  unknown: 'Список разделов панели сейчас недоступен.',
} as const

/** The panel as panelDrive.ts drives it: the store's panel state, and a wait for the panel's own confirmation. */
const panelView = (s: ReturnType<typeof useStore.getState>): PanelView => ({ open: s.panel.open, ready: s.panel.ready, at: s.panel.at, signedIn: s.panel.signedIn })
const panelIo: PanelIo = {
  view: () => panelView(useStore.getState()),
  open: (to) => useStore.getState().openPanel(to),
  close: () => useStore.getState().closePanel(),
  waitFor: (ok, ms) =>
    new Promise((resolve) => {
      if (ok(panelView(useStore.getState()))) return resolve(true)
      const stop = useStore.subscribe((s) => {
        if (!ok(panelView(s))) return
        stop()
        window.clearTimeout(timer)
        resolve(true)
      })
      const timer = window.setTimeout(() => {
        stop()
        resolve(false)
      }, ms)
    }),
  pause: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
}

/**
 * The model's panel tool (the bridge's controlPanel.mjs), carried out here:
 * the same steps and the same confirmation as his own phrases, and the answer
 * is what the panel did — so the model can say only that. Sections are named
 * in words or by address and found in the panel's registry.
 */
async function panelControl(req: { steps: Array<{ action: string; section?: string; tab?: string }> }): Promise<Record<string, unknown>> {
  if (EMBEDDED || !PANEL_BASE) return { ok: false, error: 'Панель управления нельзя открыть поверх ядра на этой странице.' }
  const reg = await PANEL_REGISTRY.load()
  const sections = reg ? reg.sections.map((x) => ({ path: x.path, title: x.title, tabs: x.tabs.map((tb) => tb.title) })) : null
  const steps: PanelStep[] = []
  let listed = false
  for (const a of req.steps.slice(0, 6)) {
    if (a.action === 'open') steps.push({ kind: 'open' })
    else if (a.action === 'close') steps.push({ kind: 'close' })
    else if (a.action === 'list') listed = true
    else if (a.action === 'section') {
      if (!reg) return { ok: false, error: 'Реестр разделов панели недоступен.', sections }
      const r = resolvePanelSection(reg, a.section ?? null, a.tab ?? null)
      if (!r) return { ok: false, error: `В панели нет раздела «${a.section ?? ''}»${a.tab ? ` с вкладкой «${a.tab}»` : ''}. Ничего не выполнено.`, sections }
      steps.push({ kind: 'section', ...r })
    } else return { ok: false, error: `Неизвестное действие «${a.action}».` }
  }
  const done = steps.length ? await drivePanel(steps, panelIo) : []
  const v = panelIo.view()
  return {
    ok: done.length === steps.length && done.every((r) => r.ok),
    done,
    said: steps.length ? sayDriven(done, steps.length) : '',
    state: { open: v.open, section: v.open ? v.at?.path ?? null : null, tab: v.open ? v.at?.tab ?? null : null, signedIn: v.signedIn },
    ...(listed || !done.every((r) => r.ok) ? { sections } : {}),
  }
}

export default function App() {
  const store = useStore
  const phase = useStore((s) => s.phase)
  const history = useRef<Msg[]>([])
  /** What the page answered without the model, for its next turn — see aside.ts. */
  const asides = useRef<Asides | null>(null)
  if (!asides.current) asides.current = createAsides(LANG)

  /**
   * Who is speaking and which turn is in flight — see floor.ts. Every speaker
   * is made through it and every turn begun through it, so a new turn ends
   * the old one, voice and question both. Every await in a turn checks
   * `stale()` on the way out: if it has moved, that turn was superseded and
   * must not touch the phase or the busy state on its way to the floor.
   */
  const floorRef = useRef<Floor<Speaker> | null>(null)
  if (!floorRef.current) floorRef.current = createFloor<Speaker>({ interrupt, trace })
  const floor = floorRef.current

  /** The one voice loop — see voiceSlot.ts. */
  const voiceSlot = useRef<VoiceSlot<Voice> | null>(null)
  const voice = () => voiceSlot.current?.current() ?? null
  /** The newest utterance answered, so one delivered twice is answered once. */
  const lastUtterance = useRef(0)
  /** Which usage limit (by its reset time) has been announced in full. */
  const limitSaid = useRef<string | null>(null)
  /** The message of the usage limit on screen: reconnecting does not lift a limit, so it stays. */
  const limitShown = useRef<string | null>(null)

  const booting = useRef(false)
  /** Stops the background-result notices (lib/notices.ts) started at boot; a second boot replaces them. */
  const noticeStop = useRef<(() => void) | null>(null)
  /** False once the page has come down: nothing may reopen the microphone then. */
  const mounted = useRef(false)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const voicePoll = useRef<ReturnType<typeof setInterval> | null>(null)
  /**
   * A music question waiting for its answer: after "Какую песню включить?" the
   * next phrase is the song; after "Нашёл …. Включить?" a yes plays it; after
   * "Нашёл несколько плейлистов: …" the next phrase picks one.
   */
  const musicAsked = useRef<{ q: MusicQuestion; until: number } | null>(null)
  /** When a music command last worked — while recent, "продолжи" means the music. */
  const musicAt = useRef(0)
  /**
   * The calendar conversation: its draft, its question, its yes. One for the
   * life of the page, so a read-back and its answer are one operation.
   */
  const calendar = useRef<CalendarFlow | null>(null)
  /** What the user has taught him a heard phrase means (voiceAlias.ts), and the dialog that teaches it (teach.ts). */
  const aliases = useRef<AliasClient | null>(null)
  const teach = useRef<Teach | null>(null)
  aliases.current ??= createAliasClient({ base: BRIDGE_HTTP_URL, trace })
  /** What the user told him about himself — his name — and the dialog that keeps it (userFact.ts). */
  const facts = useRef<FactClient | null>(null)
  const names = useRef<NameDialog | null>(null)
  facts.current ??= createFactClient({ base: BRIDGE_HTTP_URL, trace })
  names.current ??= createNameDialog()
  teach.current ??= createTeach()
  if (!calendar.current) calendar.current = createCalendarFlow({ api: bridgeCalendar })

  // -- helpers --------------------------------------------------------------

  const clearIdle = () => {
    if (idleTimer.current) clearTimeout(idleTimer.current)
    idleTimer.current = null
  }

  const goDormant = (reason = 'dormant') => {
    trace('app:dormant')
    clearIdle()
    // Standing down ends the turn in flight, its question to the brain
    // included: an answer nobody will hear must not go on running tools.
    floor.supersede(reason)
    // Standing down drops any calendar draft: a yes to his name later must not
    // write a meeting read back minutes ago.
    calendar.current?.cancel()
    const s = store.getState()
    s.setCaption('')
    s.setActiveTool(null)
    music.working(false)
    music.duck(false)
    sfx.duck(false)
    s.setPhase('dormant')
  }

  /** Open the mic and wait. `window` is how long before he gives up. */
  const listen = (window: number) => {
    clearIdle()
    // A rearm that was waiting when the page came down: no new idle timer.
    if (!mounted.current) return
    const s = store.getState()
    s.setCaption('')
    s.setPhase('listening')
    sfx.play('listen')
    idleTimer.current = setTimeout(() => goDormant('idle'), window)
  }

  /**
   * listen(), once he has finished speaking and the recogniser has been
   * brought up clean — see rearm in voice.ts. The cue is the user's signal to
   * start, so it must not sound while nothing is capturing. `still` is checked
   * after the wait: something else may have taken the floor meanwhile.
   */
  const listenWhenReady = async (window: number, still: () => boolean) => {
    const ok = (await voice()?.rearm()) ?? false
    if (!still()) return
    // A failed turn's own message matters more than this one.
    if (!ok && !store.getState().error) {
      trace('app:not-ready')
      store
        .getState()
        .setError(NOT_READY)
    }
    if (ok) clearNotReady()
    listen(window)
  }

  // -- one turn -------------------------------------------------------------

  const respond = async (said: string, source = 'utterance'): Promise<void> => {
    // Ends the turn in flight, if any: its voice is cut and its question
    // interrupted before this one says or asks anything.
    const utteredAt = performance.now()
    const t = floor.begin(source)
    const stale = t.stale
    trace('app:respond', { len: said.length, turn: t.id })

    clearIdle()
    const s = store.getState()
    // Trouble outside him that the last turn ran into (the usage limit, the
    // network) is not this turn's: if it persists, this turn says so again.
    if (s.error && s.errorKind === 'service') s.setError(null)
    s.setLinkNote(null)
    // Last turn's panels and blades go now, before the new answer starts
    // putting its own up. Anything the model marked sticky survives.
    s.clearPanels()
    s.clearBlades()
    s.setCaption('')
    s.pushTurn({ id: newId(), role: 'user', text: said })
    s.setPhase('thinking')

    // A calendar question waiting for its answer hears it first, then music
    // commands, then calendar commands — no model turn for any of them. A stop
    // none of them took is a stop, not a question — see routePhrase.
    const route = await routePhrase(said, {
      calendarWaiting: () => calendar.current?.waiting() ?? false,
      calendar: (p) => calendarTurn(p, t),
      music: musicCommand,
      playMusic: (c) => musicTurn(c, t, said),
      stale,
      teach: (p) => teachTurn(p, t),
      alias: usingBridge ? (p) => aliasTurn(p, t) : undefined,
      // «Открой проект Юг-Трансфер» and the panel's own commands (open, close, a section, what is in it):
      // the panel goes up over the core and the conversation goes on (panelTurn).
      project: (p) => isOpenProject(p) || panelStepsOf(p) !== null,
      openProject: () => panelTurn(t, said),
      local: (p) =>
        localAnswer(p, { now: new Date(), voice: store.getState().voice, connected: !usingBridge || isConnected() }),
      sayLocal: (answer) => localTurn(answer, t, said),
      // After the stop and every command: an answer the user taught him.
      known: usingBridge ? (p) => knownAnswer(p) : undefined,
      sayKnown: (answer) => localTurn(answer, t, said, 'known'),
    })
    if (route === 'stop') {
      t.done('stop')
      listen(FOLLOW_UP_MS)
      return
    }
    // What went to the model is what a correction may be about: «нет, я сказал…».
    if (route === 'model') teach.current?.noteHeard(said)
    if (route !== 'model') return

    const spk = t.speaker(() => createSpeaker())
    sfx.duck(true)
    music.duck(true)

    const turnId = newId()
    let started = false
    let filled = false
    /**
     * A word at once when a long wait is likely. The bridge says how it sorted
     * the question before the model has begun; anything it did not put on
     * 'low' — a lookup, something to think through — is measured in seconds
     * to the first word (13.5 s for the weather, 12.5 s for a comparison), so
     * a short canned line goes out if nothing has started shortly after. Never
     * for a quick question, never twice, never over the answer, and no model
     * turn for it: the lines are fixed (fillers.ts).
     */
    let early = 0
    const stopEarly = () => window.clearTimeout(early)
    /**
     * A word while the work goes on: the screen says he is speaking while he is, and goes back to the work after.
     * Left on «ОБРАБОТКА», the core and the voice said two different things.
     */
    let backToWork = 0
    const sayWhileWorking = (say: () => void) => {
      const was = store.getState().phase
      store.getState().setPhase('speaking')
      say()
      window.clearInterval(backToWork)
      backToWork = window.setInterval(() => {
        if (stale() || started) return window.clearInterval(backToWork)
        if (speechActive()) return
        window.clearInterval(backToWork)
        store.getState().setPhase(was)
      }, 150)
    }

    // What the page answered by itself since the model last heard from us.
    const sent = asides.current!.pending()

    try {
      const { text } = await t.ask(() => ask(said, history.current, {
        // For the bridge's latency line: how long the phrase waited to be whole, and how long the page then took.
        timing: () => ({ hold: voiceDiag.phraseHoldMs, route: Math.round(performance.now() - utteredAt) }),
        onEffort: (level) => {
          if (level === 'low' || filled || started) return
          stopEarly()
          early = window.setTimeout(
            () => {
              if (stale() || filled || started) return
              filled = true
              sayWhileWorking(() => spk.say(level === 'high' ? considering() : checking()))
            },
            level === 'high' ? EARLY_WORD_HIGH_MS : EARLY_WORD_MS,
          )
        },
        onText: (delta) => {
          if (stale()) return
          if (!started) {
            stopEarly()
            started = true
            store.getState().setPhase('speaking')
            // The answer arriving is what ends the tool phase — a timer would
            // clear the readout while a slow tool was still running.
            store.getState().setActiveTool(null)
            music.working(false)
            store.getState().setModelDown(null)
            store.getState().pushTurn({ id: turnId, role: 'jarvis', text: '' })
          }
          store.getState().appendToLastTurn(delta)
          spk.push(delta)
        },
        onTool: (name) => {
          if (stale()) return
          // Only claim the tooling phase while he has nothing to say yet.
          // Setting it unconditionally pinned the machine in 'tooling' for the
          // rest of any answer that called a tool after it started talking,
          // which also broke the reactor's lip-sync for the remainder.
          if (!started) store.getState().setPhase('tooling')
          store.getState().setActiveTool(name)
          sfx.play('tool')
          music.working(true)
          // Say something the moment work starts — a tool can take ten seconds
          // and silence that long reads as a crash. Once per turn only; a
          // chain of five tools shouldn't produce five apologies.
          if (!filled && !started) {
            stopEarly()
            filled = true
            sayWhileWorking(() => spk.say(forTool(name)))
          }
        },
      }, sent))
      // They went in with this question: not to be handed over again. Only
      // these — one the page answered while this turn ran is still to go.
      asides.current!.drop(sent.map((a) => a.id))

      trace('app:answer', { len: text.length, stale: stale() })
      if (stale()) return

      // An answer that arrived whole, with no streamed deltas, was shown and
      // spoken by nothing above — the turn ended in silence. Say it now.
      if (!started && text) {
        started = true
        store.getState().setPhase('speaking')
        store.getState().setActiveTool(null)
        music.working(false)
        store.getState().pushTurn({ id: turnId, role: 'jarvis', text })
        spk.push(text)
      }

      // The bridge keeps conversation state in its own session, so history is
      // only threaded through on the direct path.
      if (!usingBridge) {
        history.current.push({ role: 'user', content: withContext(said, asideNote(sent)) })
        history.current.push({ role: 'assistant', content: text || '…' })
        if (history.current.length > 16) {
          history.current = history.current.slice(-16)
        }
      }

      await spk.end()
      if (stale()) return
      t.done('answered')
      sfx.play('done')
    } catch (err) {
      if (stale()) return
      t.done('failed')
      console.error(err)
      // No model to ask: said in the dialog and in the status, not aloud. He has nothing to say, so nothing pretends he has.
      if (err instanceof ServiceError && err.kind === 'unavailable') {
        const s = store.getState()
        s.setModelDown(err.message)
        s.pushTurn({ id: newId(), role: 'jarvis', system: true, text: err.message })
        return
      }
      // The connection went under the question (a VPN or network switch): the
      // redial is already on it and the reconnect is on screen, quietly. Not a
      // fault, no alarm — the reconnect says whether to ask again.
      if (err instanceof ServiceError && err.kind === 'link') {
        store.getState().setLinkNote(LINK_CUT)
        return
      }
      sfx.play('error')
      const service = err instanceof ServiceError
      store
        .getState()
        .setError(err instanceof Error ? err.message : 'Something went wrong.', service ? 'service' : 'fault')
      // The usage limit, said aloud — the user may not be looking at the
      // screen. Once in full for each limit, then briefly: the bridge
      // answers every question at once while it holds (see modelPause in
      // server.mjs), so this is one line per question, never a repeat.
      if (service && err.kind === 'rate') {
        stopEarly()
        const first = limitSaid.current !== (err.resetAt ?? 'unknown')
        limitSaid.current = err.resetAt ?? 'unknown'
        // Nothing is being processed any more: the limit line is being said.
        limitShown.current = err.message
        store.getState().setPhase('speaking')
        spk.say(limitLine(err.resetAt, first))
        await spk.end()
        if (stale()) return
      }
    } finally {
      stopEarly()
      // Whatever the turn showed, the bridge says what holds now.
      void probeModel().then((why) => {
        if (why !== undefined) store.getState().setModelDown(why)
      })
      if (!stale()) {
        t.release(spk)
        sfx.duck(false)
        music.duck(false)
        store.getState().setActiveTool(null)
        music.working(false)
        // Stay open. Having to say his name again to add one more sentence is
        // the difference between a conversation and a vending machine.
        void listenWhenReady(FOLLOW_UP_MS, () => !stale())
      }
    }
  }

  // -- music ------------------------------------------------------------------

  /**
   * The music command in a phrase, if it is one — including the answer to a
   * music question he has just asked. Anything else clears that question.
   */
  const musicCommand = (said: string): MusicIntent | null => {
    const asked = musicAsked.current
    musicAsked.current = null
    const direct = parseMusicCommand(said, { inMusic: Date.now() - musicAt.current < MUSIC_CONTEXT_MS })
    if (direct || !asked || Date.now() > asked.until) return direct
    const q = asked.q
    const yesNo = parseYesNo(said)
    if (q.ask === 'confirm') return yesNo === 'yes' ? q.then : null
    // A refusal is not a title, and nor is a stop: "хватит" is not a song.
    if (yesNo === 'no' || STOP_ONLY.test(said)) return null
    const answer = said.trim().replace(/[.!?]+$/, '')
    if (q.ask === 'which') {
      // "Второй" picks by position; anything else is the name itself.
      const nth = ['перв', 'втор', 'трет', 'четв', 'пят'].findIndex((p) => answer.toLowerCase().startsWith(p))
      return { action: 'playlist', name: q.options[nth] ?? answer, play: true }
    }
    if (q.kind === 'playlist') return { action: 'playlist', name: answer, play: q.play }
    // "Какую песню?" — "Группа крови".
    return { action: 'search', query: answer, kind: q.kind, play: q.play }
  }

  /**
   * Carry out a music command and say what actually happened. The reply comes
   * from the player's state as the bridge read it back, so "включаю" is only
   * said when the music did start.
   */
  const musicTurn = async (intent: MusicIntent, t: Turn<Speaker>, said: string): Promise<void> => {
    const stale = t.stale
    const r = intent.action === 'clarify' ? { code: 'ok' as const } : await runMusic(intent)
    if (stale()) return
    trace('app:music', { action: intent.action, code: r.code })
    const text = musicReply(intent, r)
    if (r.code === 'ok' || r.playing) musicAt.current = Date.now()
    const question: MusicQuestion | null =
      intent.action === 'clarify'
        ? { ask: 'what', kind: intent.kind, play: intent.play }
        : r.code === 'ambiguous' && r.options?.length
          ? { ask: 'which', options: r.options }
          : (intent.action === 'search' || intent.action === 'playlist') && !intent.play && r.code === 'ok' && r.found
            ? { ask: 'confirm', then: { ...intent, play: true } }
            : null
    const asking = !!question
    if (question) musicAsked.current = { q: question, until: Date.now() + MUSIC_ANSWER_MS }

    const s = store.getState()
    s.pushTurn({ id: newId(), role: 'jarvis', text })
    asides.current!.add(said, text)
    s.setPhase('speaking')
    const spk = t.speaker(() => createSpeaker(), 'music')
    spk.say(text)
    await spk.end()
    if (stale()) return
    t.release(spk)
    t.done('music')
    // Music now coming out of the speakers would be heard as the next
    // question, so he stands by for his name — unless he has just asked one.
    // The recogniser is brought up clean at once either way (see rearm), so
    // "Джарвис, пауза" right after he speaks is not lost to a restart.
    if (r.playing && !asking) {
      void voice()?.rearm()
      goDormant('music playing')
    } else void listenWhenReady(FOLLOW_UP_MS, () => !stale())
  }

  // -- the page's own answers --------------------------------------------------

  /**
   * Say an answer the page had itself — the time, the date, his name, his
   * voice (localAnswer.ts). No model turn, so nothing to interrupt; the
   * floor still owns the voice, so a newer turn cuts it like any other.
   */
  const localTurn = async (
    answer: string,
    t: Turn<Speaker>,
    said: string,
    how: 'local' | 'known' = 'local',
  ): Promise<void> => {
    const stale = t.stale
    trace(`app:${how}`, { len: answer.length })
    const s = store.getState()
    s.pushTurn({ id: newId(), role: 'jarvis', text: answer })
    asides.current!.add(said, answer)
    s.setPhase('speaking')
    const spk = t.speaker(() => createSpeaker(), how)
    spk.say(answer)
    await spk.end()
    if (stale()) return
    t.release(spk)
    t.done(how)
    void listenWhenReady(FOLLOW_UP_MS, () => !stale())
  }

  /**
   * «Открой проект Юг-Трансфер»: this tab goes to the platform's page, after a
   * short fade — no model turn, nothing on the computer, no new tab. Asked
   * again while it is on its way, it is not started twice.
   */
  const projectTurn = async (t: Turn<Speaker>, said: string, lead = ''): Promise<void> => {
    if (store.getState().projectGoing) return
    // Asked from the panel's own emblem: the platform is the page around him.
    if (EMBEDDED) {
      trace('app:project', { result: 'here' })
      await localTurn(lead ? `${lead} ${PROJECT_SAY.here}` : PROJECT_SAY.here, t, said)
      return
    }
    // The tab goes after the fade AND once the spoken «Открываю Юг-Трансфер» has ended (or been cut by
    // «Стоп» or a newer turn): leaving on the fade's timer alone cut the phrase at about 0.9 s of its 2.
    let spokenDone = () => {}
    const spoken = new Promise<void>((resolve) => (spokenDone = resolve))
    const r = openProject(YUG_URL, {
      mobile: isMobileDevice(navigator),
      base: location.href,
      reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      nav: window.location,
      later: (run, ms) =>
        void setTimeout(() => void whenSpoken(spoken, SPEECH_WAIT_MS, (go, cap) => void setTimeout(go, cap)).then(run), ms),
    })
    if (r.url) store.getState().setProjectGoing(r.url)
    trace('app:project', { result: r.result })
    try {
      await localTurn(lead ? `${lead} ${r.say}` : r.say, t, said)
    } finally {
      spokenDone()
    }
  }

  /**
   * What a phrase asks of the control panel (intents.ts), from the panel's own
   * registry. Only where the panel can be put up over the core: in the panel's
   * emblem, or with a panel on another site, «открой проект» goes on as
   * before and nothing else is the panel's.
   */
  const panelStepsOf = (said: string): PanelCommand[] | null => {
    if (EMBEDDED || !PANEL_BASE) return null
    const reg = PANEL_REGISTRY.current()
    // Not read yet (the panel was down at start-up): read for the next phrase; this one is the model's.
    if (!reg) void PANEL_REGISTRY.load()
    return parsePanelSequence(said, reg, { open: store.getState().panel.open })
  }

  /**
   * The control panel, put up over the core (PanelOverlay), taken down, moved
   * to a section, or described — one step or several in order («открой панель,
   * проверь статистику инстаграм и вернись к ядру») — with no model turn, and
   * nothing else changes: the page, the microphone, the voice loop and the
   * conversation go on. Each step waits for the panel to confirm it
   * (panelDrive.ts), and what he says afterwards is what the panel did. Where
   * the panel cannot be put up here, «открой проект» takes the tab there, as before.
   */
  const panelTurn = async (t: Turn<Speaker>, said: string, lead = '', given?: PanelCommand[]): Promise<void> => {
    if (EMBEDDED || !PANEL_BASE) return projectTurn(t, said, lead)
    const steps: PanelCommand[] = given ?? panelStepsOf(said) ?? [{ kind: 'open' }]
    const parts: string[] = []
    // «Какие разделы есть» is said, not done: on its own, or after the steps.
    const acts = steps.filter((c): c is PanelStep => c.kind !== 'list')
    if (acts.length) {
      const done = await drivePanel(acts, panelIo)
      trace('app:panel', { steps: acts.map((c) => c.kind).join(','), ok: done.filter((r) => r.ok).length, of: acts.length })
      parts.push(sayDriven(done, acts.length))
    }
    if (steps.some((c) => c.kind === 'list')) {
      const reg = await PANEL_REGISTRY.load()
      parts.push(reg ? describeSections(reg) : PANEL_SAY.unknown)
    }
    if (t.stale()) return
    await localTurn(lead ? `${lead} ${parts.join(' ')}` : parts.join(' '), t, said)
  }

  /**
   * Carry out a command of the catalogue (intents.ts). Only intents the page
   * itself has are here; a taught phrase reaches this and nothing else.
   */
  const runCommand = async (c: Command, t: Turn<Speaker>, said: string, lead = ''): Promise<void> => {
    switch (c.intent) {
      case 'open-project':
        return panelTurn(t, said, lead, [{ kind: 'open' }])
    }
  }

  /** Save a taught phrase: the bridge makes a candidate, the user's «да» confirms it. Never throws; false when it was not saved. */
  const saveTaught = async (o: Offer): Promise<boolean> => {
    if (!usingBridge) return false
    const p = await aliases.current!.propose(o.heard, o.corrected, o.command)
    if (!p) return false
    if (p.duplicate) return true
    // Another meaning already stands for this phrase: a spoken «да» does not settle it, a person does.
    if (p.conflict) return false
    return aliases.current!.confirm(p.id, p.token)
  }

  /**
   * The teaching dialog (teach.ts), asked first of every phrase: a correction
   * becomes an offer to remember it, and only the answer to that open offer
   * saves anything. True when the phrase was the dialog's.
   */
  const teachTurn = async (said: string, t: Turn<Speaker>): Promise<boolean> => {
    const step = teach.current!.step(said)
    trace('app:teach', { step: step.kind })
    // A bridge that keeps no aliases (an older one, the feature off) is not offered anything to remember: the phrase goes on as it always did.
    if (step.kind === 'offer' && !(await aliases.current!.probe())) {
      teach.current!.reset()
      trace('app:teach', { offer: false, why: 'no-aliases' })
      return false
    }
    switch (step.kind) {
      case 'none':
        // Not about a taught phrase: perhaps the user is telling his name (userFact.ts).
        return nameTurn(said, t)
      case 'offer':
        names.current!.reset()
        await localTurn(step.say, t, said)
        return true
      case 'again':
        await localTurn(step.say, t, said)
        return true
      case 'cancel':
        await localTurn(TEACH_SAY.cancelled, t, said)
        return true
      case 'decline':
        await runCommand(step.offer.command, t, said, 'Не запоминаю.')
        return true
      case 'save': {
        const saved = await saveTaught(step.offer)
        trace('app:teach', { saved })
        await runCommand(step.offer.command, t, said, saved ? 'Запомнил.' : 'Запомнить не удалось, но выполняю.')
        return true
      }
    }
  }

  /** A phrase the user taught him: carried out when the bridge confirms it, otherwise the phrase goes on as before. */
  const aliasTurn = async (said: string, t: Turn<Speaker>): Promise<boolean> => {
    const hit = await aliases.current!.lookup(said)
    if (!hit || t.stale()) return false
    trace('app:alias', { intent: hit.command.intent })
    await runCommand(hit.command, t, said)
    return true
  }

  /**
   * The user tells his name («меня зовут Владимир», userFact.ts): JARVIS reads
   * it back and asks, and only an exact «да» to that open offer has the bridge
   * keep it — so a reload does not lose it. It is said to be kept only when the
   * bridge says it was; a bridge that keeps no such facts is not offered
   * anything, and the sentence goes to the model as it always did. True when the
   * phrase was the dialog's.
   */
  const nameTurn = async (said: string, t: Turn<Speaker>): Promise<boolean> => {
    const step = names.current!.step(said)
    if (step.kind === 'none') return false
    trace('app:name', { step: step.kind })
    switch (step.kind) {
      case 'offer':
        if (!usingBridge || !(await facts.current!.probe())) {
          names.current!.reset()
          trace('app:name', { offer: false, why: 'no-facts' })
          return false
        }
        teach.current!.reset()
        await localTurn(step.say, t, said)
        return true
      case 'again':
        await localTurn(step.say, t, said)
        return true
      case 'cancel':
        await localTurn(FACT_SAY.cancelled, t, said)
        return true
      case 'decline':
        await localTurn(FACT_SAY.declined, t, said)
        return true
      case 'save': {
        const kept = await facts.current!.save(step.name)
        trace('app:name', { saved: kept !== null })
        await localTurn(kept ? FACT_SAY.saved(kept.name) : FACT_SAY.failed, t, said)
        return true
      }
    }
  }

  // -- calendar ----------------------------------------------------------------

  /**
   * Hand a phrase to the calendar flow. True if it was the calendar's — the
   * reply has been spoken — false if the phrase is for someone else.
   */
  const calendarTurn = async (said: string, t: Turn<Speaker>): Promise<boolean> => {
    const stale = t.stale
    const reply = await calendar.current!.handle(said)
    if (!reply) return false
    // Superseded while the calendar answered. Whatever it did is done — a
    // write is never repeated — but this turn says nothing more.
    if (stale()) {
      floor.log('calendar:stale-reply', { of: t.id })
      return true
    }
    trace('app:calendar', { asks: reply.expectAnswer })
    const s = store.getState()
    s.pushTurn({ id: newId(), role: 'jarvis', text: reply.say })
    asides.current!.add(said, reply.say)
    s.setPhase('speaking')
    const spk = t.speaker(() => createSpeaker(), 'calendar')
    // push, not say: a list of meetings is several sentences.
    spk.push(`${reply.say} `)
    await spk.end()
    // Cut off (someone spoke over it, a new turn began): not heard, so its
    // confirmation word will not be taken — the flow says it again first.
    if (stale()) return true
    if (reply.readBack) calendar.current?.heard(reply.readBack)
    t.release(spk)
    t.done('calendar')
    void listenWhenReady(FOLLOW_UP_MS, () => !stale())
    return true
  }

  // -- voice events ---------------------------------------------------------

  /** What the voice loop should do with what it hears, derived from phase. */
  const mode = (): VoiceMode => {
    switch (store.getState().phase) {
      case 'offline':
      case 'boot':
        return 'deaf'
      case 'dormant':
        return 'wake'
      case 'waking':
      case 'listening':
        return 'command'
      default:
        return 'guard' // thinking, tooling, speaking
    }
  }

  const onWake = (trailing: string) => {
    const phase = store.getState().phase
    trace('app:wake', { phase, trailing: trailing.length })
    if (phase === 'offline' || phase === 'boot') return

    store.getState().setError(null)
    sfx.play('wake')
    // The start-up greeting can still be playing when he is first woken; cut
    // it off rather than answer over it in a second voice.
    floor.silence('wake')

    // "Jarvis, what's happening in AI this week" in one breath. Waiting for a
    // greeting he didn't need is the most common way an assistant wastes time.
    if (trailing) {
      void respond(trailing, 'wake')
      return
    }

    store.getState().setPhase('waking')

    // Answer to his name. Deliberately NOT awaited any more: the microphone is
    // already open and the echo filter knows his voice, so the user can talk
    // straight over the greeting instead of waiting it out. Whatever the user
    // then says begins a turn, and beginning a turn cuts this off.
    const greeting = floor.claim(() => createSpeaker(), 'attention')
    greeting.say(attention())
    void greeting.end().then(() => floor.release(greeting))

    listen(AWAIT_SPEECH_MS)
  }

  /**
   * Someone started talking. This is the whole point of the rewrite: he stops,
   * immediately, whatever he was doing.
   */
  const onSpeechStart = () => {
    clearIdle()
    const phase = store.getState().phase
    trace('app:speech-start', { phase })
    if (phase === 'offline' || phase === 'boot' || phase === 'dormant') return

    const wasBusy =
      phase === 'thinking' || phase === 'tooling' || phase === 'speaking'

    if (wasBusy) {
      // His voice is cut at once, but the work in flight goes on (owner TZ 06.12.2026): a stop ends the speech, not
      // the task. What he says next decides — a new question replaces the turn (respond() supersedes it), «отмена»
      // cancels it, «стоп / замолчи / хватит / тихо» leave it to finish silently.
      floor.silence('barge-in')
      sfx.duck(false)
      music.duck(false)
    } else {
      // "Да, сэр?" still going as the user starts: they have the floor now.
      floor.silence('speech-start')
    }
    store.getState().setPhase('listening')
  }

  const onUtterance = (text: string, id: number) => {
    const phase = store.getState().phase
    trace('app:utterance', { phase, len: text.length, id })
    // One utterance, one answer. A second delivery of the same one would begin
    // a second turn — interrupting the first, possibly after a tool has run.
    if (id <= lastUtterance.current) {
      floor.log('utterance:duplicate', { id })
      return
    }
    lastUtterance.current = id
    floor.log('utterance', { id, len: text.length, phase })
    if (phase === 'offline' || phase === 'boot' || phase === 'dormant') {
      trace('app:ignored', { reason: phase })
      return
    }

    // People keep using his name as a vocative once they're already talking to
    // him. Strip it rather than sending "jarvis" to the model as a question.
    if (BARE_NAME.test(text)) {
      trace('app:ignored', { reason: 'bare-name' })
      listen(AWAIT_SPEECH_MS)
      return
    }
    const said = text.replace(LEADING_NAME, '').trim()
    if (!said) {
      trace('app:ignored', { reason: 'empty-after-name' })
      listen(AWAIT_SPEECH_MS)
      return
    }
    // Stay open for the next question; listen() also re-arms the idle timer
    // that the barge-in cleared.
    if (STOP_ONLY.test(said)) {
      // A stop ends an open offer to remember a phrase: nothing is saved, nothing is run.
      teach.current?.reset()
      names.current?.reset()
      // Only an explicit «отмена» cancels the task in flight; the other stops only silenced it.
      if (CANCEL_WORD.test(said) && floor.asking()) {
        floor.supersede('cancel')
        store.getState().setActiveTool(null)
        music.working(false)
      }
      // The barge-in before this utterance did the cutting; this records what
      // it found — sound coming out or not, sentences thrown away — next to
      // the speak:cut and turn:superseded it produced.
      floor.log('stop', { word: said.slice(0, 20), playing: ttsDiag.lastCut.playing, dropped: ttsDiag.lastCut.dropped })
      // "Отмена" to a calendar read-back is its answer: let the flow refuse
      // the draft and say so, rather than leaving it to a later "да".
      if (calendar.current?.waiting()) {
        void respond(said)
        return
      }
      trace('app:ignored', { reason: 'stop' })
      listen(FOLLOW_UP_MS)
      return
    }

    void respond(said)
  }

  const onPartial = (text: string) => {
    store.getState().setCaption(text)
  }

  const onVoiceError = (message: string) => {
    floor.log('voice:error', { message: message.slice(0, 60) })
    store.getState().setError(message)
    // A loop that can no longer hear is restarted by a touch on the page — the
    // only thing a phone has instead of the space bar.
    setTimeout(() => {
      const v = voice()
      if (v && !v.ok()) requestMicTap()
    }, 0)
  }

  /** What the status line says about hearing: the browser's own recogniser standing in still hears. */
  const onVoiceHealth = (health: VoiceHealth) => {
    floor.log('voice:health', { health })
    store.getState().setVoiceHealth(health === 'recovering' ? 'recovering' : health === 'down' ? 'down' : 'ok')
    if (health === 'live') clearNotReady()
  }

  if (!voiceSlot.current) {
    voiceSlot.current = makeVoiceSlot(
      () => startVoice({ mode, onWake, onSpeechStart, onPartial, onUtterance, onError: onVoiceError, onHealth: onVoiceHealth }),
      floor.log,
    )
  }

  /**
   * Which JARVIS has the microphone, among his own pages and panel emblems in
   * other tabs — see micOwner.ts. Losing it stands him down and lets the
   * microphone go; getting it back (the tab activated after this one closed,
   * or a press here) starts the loop again, without waking him.
   */
  const onMicOwner = (owns: boolean) => {
    floor.log('mic:owner', { owns })
    store.getState().setMicElsewhere(!owns)
    const phase = store.getState().phase
    if (!mounted.current || phase === 'offline') return
    if (!owns) {
      // Lost even mid-start: a loop the start-up has just begun is stopped as it arrives.
      if (phase !== 'boot') goDormant('mic-elsewhere')
      voiceSlot.current?.stop()
      releaseMic()
      return
    }
    // The start-up starts the loop itself, once it knows whose it is.
    if (phase === 'boot') return
    // For the bridge's log, one of its known words: the loop coming back.
    noteVoiceStart('recover')
    void voiceSlot.current?.start().then((v) => {
      if (!v.ok()) requestMicTap()
      else void startAnalyser().catch(() => {})
    })
  }
  const ownerRef = useRef<MicOwner | null>(null)
  if (!ownerRef.current) ownerRef.current = browserMicOwner((owns) => onMicOwner(owns))
  const owner = ownerRef.current

  /** What to say when the microphone is not working, and what to do about it. */
  const RETRY_MIC = EMBEDDED
    ? LANG === 'ru'
      ? 'Микрофон не работает. Нажмите на эмблему, чтобы запустить его снова.'
      : 'The microphone is not working. Press the emblem to start it again.'
    : LANG === 'ru'
      ? 'Микрофон не работает. Коснитесь экрана или нажмите пробел, чтобы запустить его снова.'
      : 'The microphone is not working. Tap the screen or press Space to start it again.'

  /**
   * Start the voice loop again after it could not start — permission refused,
   * no microphone. The slot replaces the dead loop; it never adds a second.
   */
  /**
   * The message for a microphone that will not start: the cause, then how to
   * start it again. In the panel's emblem the cause alone when it already says
   * what to do — the emblem is small, and any press in the panel is the touch.
   */
  const withRetry = (shown: string | null) => (EMBEDDED && shown ? shown : `${shown ?? ''} ${RETRY_MIC}`.trim())

  const retryVoice = async () => {
    // From a key press or a touch: start the capture's audio inside it.
    primeCapture()
    // A press is this tab being used: the microphone is its again.
    await owner.claim()
    noteVoiceStart('retry')
    store.getState().setError(null)
    // A loop fed a stream that has stopped hearing still calls itself working,
    // and start() would hand that same deaf loop back: replace it instead.
    if (!micAlive()) {
      voiceSlot.current!.stop()
      releaseMic()
    }
    const v = await voiceSlot.current!.start()
    if (!v.ok()) {
      store.getState().setError(withRetry(store.getState().error))
      requestMicTap()
    }
    else void listenWhenReady(AWAIT_SPEECH_MS, () => store.getState().phase === 'dormant')
  }

  /**
   * The bridge is back. A long enough outage used up the recogniser's tries, and it was left waiting for a touch: on a
   * screen saying «ожидание», with nothing listening. The bridge is what it was waiting for, so it comes back with it.
   */
  const voiceAfterLink = () => {
    const s = store.getState()
    // What the outage or the last turn left on the screen is over with the link; a usage limit still holds.
    if (s.error && s.errorKind === 'service' && s.error !== limitShown.current) s.setError(null)
    void afterLinkProbe()
  }

  /** The link is up, and with it what the bridge says it can do: asked first, because all that follows goes by the answer. */
  const afterLinkProbe = async () => {
    let c = await probeCapabilities()
    for (let round = 0; round < LINK_PROBE_ROUNDS && !bridgeAnswered(); round++) {
      await new Promise((r) => setTimeout(r, LINK_PROBE_PAUSE_MS))
      c = await probeCapabilities()
    }
    if (!mounted.current) return
    const s = store.getState()
    // A page opened with no bridge said «only text»: the voice is back, and the screen says so.
    if (bridgeAnswered()) {
      s.setVoice(currentVoiceName())
      if (c.ttsEngine) s.setBootStep('voice', 'ok')
    }
    if (s.phase === 'offline' || s.phase === 'boot' || s.micElsewhere) return
    const current = voice()
    if (s.voiceHealth !== 'down') {
      // On the browser's recogniser for now: the real one is tried again at once, not at its next minute.
      if (current?.poke) return current.poke()
      // Opened with no bridge, the loop has only the browser's recogniser and nothing to bring the real one back: a new
      // loop, between phrases, not over his voice.
      const quiet = s.phase === 'dormant' || s.phase === 'listening'
      if (!c.sttRealtime || voiceDiag.engine !== 'browser' || !quiet) return
    }
    noteVoiceStart('recover')
    voiceSlot.current?.stop()
    void voiceSlot.current?.start().then((v) => {
      if (!v.ok()) return requestMicTap()
      void startAnalyser().catch(() => {})
      // What was said about the dead recogniser no longer holds.
      if (store.getState().errorKind === 'fault') store.getState().setError(null)
      void listenWhenReady(AWAIT_SPEECH_MS, () => store.getState().phase === 'dormant')
    })
  }

  // -- power on -------------------------------------------------------------

  /**
   * `take` decides whether this start takes the microphone: a press always
   * does (the default); the panel's emblem, started with no press, only when
   * the tab came from his own page or no other JARVIS has it.
   */
  const powerOn = async (take: () => Promise<void> = () => owner.claim()) => {
    // The ignition button and the space bar can both land here, and the phase
    // only moves after the first await — so without this a double press boots
    // twice, arming two voice loops and two download polls.
    if (booting.current) return
    booting.current = true
    // Still inside the press: the capture's audio is started now, not after
    // the boot's awaits, when a phone no longer counts it as the user's.
    primeCapture()

    try {
      await take()
      await ignite()
    } catch (err) {
      // The guard must not outlive a failed boot. Audio unlock can be refused,
      // the microphone prompt dismissed, the bridge unreachable at the wrong
      // moment — and with the flag still latched the ignition button was dead
      // for the rest of the page, recoverable only by reloading. Reset it and
      // put the button back so the user can simply press it again.
      booting.current = false
      console.error('[jarvis] power-up failed:', err)
      store.getState().setBootAct('splash')
      store.getState().setPhase('offline')
      store
        .getState()
        .setError(
          err instanceof Error
            ? `Power-up failed: ${err.message}`
            : 'Power-up failed. Click to try again.',
        )
    }
  }

  /**
   * Space on his page, the emblem pressed in the panel: start him if he is
   * off, stop him if he is answering (and listen), start the microphone again
   * if it is down, and otherwise wake him without his name.
   */
  const talk = () => {
    const phase = store.getState().phase
    if (phase === 'offline') {
      void powerOn()
    } else if (phase === 'boot') {
      /* ignore — the boot sequence owns the phase until it finishes */
    } else if (
      phase === 'thinking' ||
      phase === 'tooling' ||
      phase === 'speaking'
    ) {
      onSpeechStart()
      listen(AWAIT_SPEECH_MS)
    } else if (voice() && (!voice()!.ok() || !micAlive())) {
      // The microphone is down: Space starts it again rather than waking
      // him to a loop that cannot hear the answer.
      void retryVoice()
    } else {
      onWake('')
    }
  }

  /**
   * The start-up greeting, spoken over the boot sequence where the recorded
   * intro used to play.
   *
   * The bridge is asked what it can speak with first: until it answers, a
   * speaker only knows the browser voice, and the greeting would come out of
   * Windows' Pavel rather than the Piper voice everything else uses. Not
   * awaited by the boot — the reactor comes up while he talks, as it did under
   * the recording. Waking him cuts it off (see onWake).
   *
   * Resolves true only if the greeting was heard to the end. Anything that
   * cuts it off — Escape, waking him — takes the floor from it first, so it
   * still holds the floor here only if it finished.
   */
  const greetOnStartup = async (text: string): Promise<boolean> => {
    // The bridge did not answer, or has no voice: no greeting at all, rather than one in another voice, or one late.
    if (!(await probeCapabilities()).tts) return false
    // Something else already has the floor — never two voices at once.
    if (floor.current()) return false
    // In the voice of every answer. The announce style put it through its own room and compressor (SpeechStyle in
    // tts.ts), and the user heard one voice greet him and another answer.
    const greeting = floor.claim(() => createSpeaker(), 'startup-greeting')
    // push, not say: cut into sentences, the first is heard while the rest
    // are still being generated.
    greeting.push(`${text} `)
    await greeting.end()
    return floor.release(greeting)
  }

  const ignite = async () => {
    const s = store.getState()
    // The boot screen's checklist. Every step below is marked by the code that
    // does the work, so it shows only what has actually been checked.
    const step = s.setBootStep
    s.resetBootSteps()
    // The splash stays up for the start-up; the greeting screen comes later.
    s.setBootAct('splash')
    // Running this at all means the application's modules have loaded.
    step('modules', 'ok')
    step('system', 'run')

    // Must happen inside the click handler — browsers won't start an
    // AudioContext or speech synthesis without a user gesture.
    await sfx.unlockAudio()
    // The panel's emblem comes up quietly: no start-up sound, no score, no
    // ambient bed under somebody else's page.
    if (!EMBEDDED) {
      sfx.play('boot')
      // The score. Must be started from inside this click handler for the same
      // reason as the rest of the audio.
      music.enable()
      // The recorded intro is English; in Russian mode he greets in his own
      // voice instead (see STARTUP_GREETING in fillers.ts) — on the greeting
      // screen, further down, not over the splash.
      if (!STARTUP_GREETING) music.playBoot()
      music.startAmbient()
    }

    s.setPhase('boot')

    // The checks that can run alongside the boot sequence. None of them
    // delays it; each only reports.
    //
    // There is no database in this application, so that line says so rather
    // than claiming a check that never ran.
    step('database', 'na')
    // The bridge says which voice it speaks with: Yandex (or Piper) is
    // the real voice module; without it the browser's own voice is a fallback.
    step('voice', 'run')
    void probeCapabilities().then((c) =>
      c.ttsEngine ? step('voice', 'ok') : step('voice', 'warn', NO_VOICE_STEP),
    )
    // The shared microphone stream — the same one the clap detector already
    // opened, so this asks for nothing new. A live audio track is the check.
    step('mic', 'run')
    // Not while another tab has it: this one does not open it at all.
    if (!owner.owns()) step('mic', 'warn', 'ДРУГАЯ ВКЛАДКА')
    else void getMic().then(
      (m) =>
        m.getAudioTracks().some((t) => t.readyState === 'live')
          ? step('mic', 'ok')
          : step('mic', 'fail', 'НЕТ СИГНАЛА'),
      (err: unknown) =>
        step('mic', 'fail', (err as DOMException)?.name === 'NotAllowedError' ? 'НЕТ ДОСТУПА' : 'НЕ НАЙДЕН'),
    )

    watchServers((servers) => store.getState().setConnected(servers))
    watchPanels((panel) => store.getState().pushPanel(panel))
    watchBlades((blade) => store.getState().pushBlade(blade))

    /**
     * Results of background agent jobs (lib/notices.ts): said in the next quiet moment — standing by, nobody speaking, no
     * question in flight, this tab owning the microphone — on the floor like any other voice, so a wake word or the user's
     * speech cuts it (and it is said again later). Written into the conversation as his line.
     */
    noticeStop.current?.()
    const notices = createNotices({
      quiet: () => store.getState().phase === 'dormant' && !floor.current() && !floor.asking() && owner.owns() && isConnected(),
      speak: async (text) => {
        const spk = floor.claim(() => createSpeaker(), 'notice')
        const s = store.getState()
        s.pushTurn({ id: newId(), role: 'jarvis', text })
        s.setPhase('speaking')
        spk.say(text)
        await spk.end()
        const heard = floor.release(spk)
        // back to standing by, unless the user took the floor meanwhile
        if (store.getState().phase === 'speaking' && !floor.current()) store.getState().setPhase('dormant')
        return heard
      },
      ack: ackNotice,
      log: (step, info) => floor.log(step, info),
    })
    watchNotices(
      (n) => notices.add(n),
      (id) => notices.drop(id),
    )
    const noticeTimer = setInterval(() => void notices.tick(), 500)
    noticeStop.current = () => clearInterval(noticeTimer)

    // The model's panel tool: carried out here, answered with what the panel did (panelControl above).
    watchPanelControl(panelControl)

    /**
     * JARVIS asking to see something.
     *
     * Announced on screen for as long as it takes, with whatever he said he was
     * looking for. The camera's own light is on too, but a hardware light that
     * appears with no explanation is exactly the thing that makes people
     * distrust an assistant — so the interface says it before they have to ask.
     */
    watchCapture(async (req) => {
      const note =
        req.mode === 'watch'
          ? req.when === 'past'
            ? req.reason || 'reviewing the last few seconds'
            : `${req.reason || 'watching'} · ${req.seconds}s`
          : req.reason || 'taking a look'
      store.getState().setLooking(note)

      // The past is only available if something has been remembering it, and
      // that only happens while the camera is on screen. Answering plainly
      // beats opening the camera and recording the next few seconds instead,
      // which is a different question from the one that was asked.
      if (req.mode === 'watch' && req.when === 'past' && camera.bufferedSeconds() < 1) {
        store.getState().setLooking(null)
        return {
          error:
            'There is no recent footage — the camera has to be open on screen ' +
            'for me to remember what just happened. Ask me to open the camera, ' +
            'and I can watch from then on.',
        }
      }

      // Held for the whole capture. Without this the stream can be torn down by
      // whoever else was using it half way through a six-second watch.
      let held = false
      try {
        await camera.holdCamera()
        held = true
        if (req.mode === 'look') return camera.grabFrame()
        if (req.when === 'past') {
          const grid = camera.recentGrid(req.seconds, 9)
          return grid ?? { error: 'There is not enough recent footage to review.' }
        }
        return await camera.watchAhead(req.seconds, 9)
      } catch (err) {
        return {
          error:
            (err as DOMException)?.name === 'NotAllowedError'
              ? 'The camera is not permitted, so I cannot see anything.'
              : `The camera could not be read: ${(err as Error)?.message ?? err}`,
        }
      } finally {
        if (held) camera.releaseCamera()
        store.getState().setLooking(null)
      }
    })

    // The interface is JARVIS's to drive. These arrive out of band, pushed
    // mid-turn the way panels are, so a command can retint the reactor or put
    // something into orbit while he is still speaking the sentence about it.
    watchUi((op, args) => {
      const s = store.getState()
      const a = (args ?? {}) as Record<string, never>
      switch (op) {
        case 'memory-review':
          window.dispatchEvent(new Event('memory-review'))
          break
        case 'patch':
          s.applyUi(args)
          break
        case 'orbit':
          if (a.action === 'add') s.addOrbit(args)
          else if (a.action === 'remove') s.removeOrbit(String(a.id))
          else s.clearOrbits()
          break
        case 'effect':
          s.fireEffect(a.kind)
          break
        case 'reset':
          s.resetUi()
          break
        case 'screen':
          s.clearScreen(a.what ?? 'all')
          break
        default:
          console.warn('[jarvis] unknown ui op:', op, args)
      }
    })
    // In bridge mode the conversation lives in the agent session. After a drop
    // the bridge gives it back when it can (resume.ts); when it cannot, say so
    // rather than let him quietly forget what the transcript on screen still
    // shows. A question cut off by the drop is never asked again on its own.
    //
    // A drop is a state, not an error (linkStatus.ts): a VPN or network switch
    // used to put "connection lost", then "connection restored", in the red
    // plate kept for real faults. Now the reconnect is shown quietly, the
    // working status returns with the socket, and only an outage that lasts is
    // said plainly, with a way to try again (Hud.tsx).
    //
    // What the page said while there was no connection is taken back once
    // there is one: the boot's "cannot reach the bridge" stayed on screen after
    // the re-dial got through on its own, telling the user something no longer
    // true.
    let bootFailure: string | null = null
    const link = createLinkStatus({ onChange: (state) => store.getState().setLink(state) })
    onVoiceNotice((n) => {
      const ru = LANG === 'ru'
      store.getState().setLinkNote(
        n === 'silent' ? (ru ? 'Озвучивание недоступно: ответ на экране.' : 'Speech is unavailable: the answer is on the screen.') : null,
      )
    })
    watchConnection((state, detail) => {
      floor.log(`ws:${state}`, { asking: floor.asking(), interrupted: Boolean(detail?.interrupted) })
      const cut = detail?.interrupted
        ? LANG === 'ru'
          ? 'Последний вопрос мог не завершиться — при необходимости задайте его снова.'
          : 'The last question may not have finished — ask it again if needed.'
        : null
      if (state === 'open' || state === 'resumed' || state === 'reconnected') voiceAfterLink()
      if (state === 'open') {
        link.restored()
        const shown = store.getState().error
        if (shown && shown === bootFailure) store.getState().setError(null)
        bootFailure = null
      } else if (state === 'lost') {
        link.lost()
      } else if (state === 'down') {
        link.down()
      } else if (state === 'resumed') {
        link.restored()
        store.getState().setLinkNote(cut)
      } else if (state === 'reconnected') {
        link.restored()
        store
          .getState()
          .setLinkNote(
            (LANG === 'ru'
              ? 'Связь восстановлена, начат новый разговор: прежний контекст недоступен.'
              : 'Reconnected on a new conversation; the earlier context was not kept.') + (cut ? ' ' + cut : ''),
          )
      }
    })
    // Everything the boot itself sets up is registered by now.
    step('system', 'ok')
    // The bridge: the socket open and the agent session starting. The direct
    // backend has no services to connect to.
    step('services', usingBridge ? 'run' : 'na')
    step('launch', 'run')
    const warming = warm().then(
      () => {
        if (usingBridge) step('services', 'ok')
      },
      (err: Error) => {
        bootFailure = err.message
        s.setError(err.message)
        step('services', 'fail', 'НЕТ СВЯЗИ')
      },
    )

    if (!usingBridge && !env.anthropicKey) {
      s.setError(
        'No Anthropic API key — copy .env.example to .env.local and set VITE_ANTHROPIC_API_KEY.',
      )
    }

    // Pull the neural voice down during the boot sequence so the first
    // "Hey Jarvis" isn't waiting on an 86MB download. Deliberately not awaited
    // — if it's slow, JARVIS comes up on the system voice and swaps over the
    // moment the model is ready.
    if (TTS_ENGINE === 'kokoro') {
      void kokoro.load()
      voicePoll.current = setInterval(() => {
        const p = kokoro.loadProgress()
        if (kokoro.isReady() || kokoro.isUnavailable()) {
          store.getState().setBootNote('')
          if (voicePoll.current) clearInterval(voicePoll.current)
          voicePoll.current = null
        } else if (p > 0 && p < 1) {
          store.getState().setBootNote(`voice ${Math.round(p * 100)}%`)
        }
      }, 200)
    }

    // The start-up scene in Boot.tsx, act by act — see lib/bootTimeline.ts.
    //
    // The splash hands over to the greeting screen once the answer to the
    // start has been seen for a moment and the bridge has said which voice it
    // speaks with — the greeting needs that answer, and a slow bridge keeps
    // the splash up rather than greeting in the wrong voice.
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
    let greeted: Promise<boolean> = Promise.resolve(false)
    if (EMBEDDED) {
      // No start-up scene and no greeting: the emblem is up as soon as it can
      // hear. Nor is the bridge waited for — while it is not there the emblem
      // says so (embed.ts) and the re-dial brings it back.
      void warming.then(() => store.getState().setConnected(connectedLabels()))
    } else {
      await Promise.all([sleep(SPLASH_AFTER_START_MS), probeCapabilities()])
      store.getState().setBootAct('greet')
      // He greets once the handover has played, never over it — and once only:
      // this is the one place the start-up greeting is started.
      const greeting = STARTUP_GREETING
      greeted = greeting
        ? sleep(HANDOVER_MS).then(() =>
            // Not if the start-up screen has been stood down meanwhile (Escape).
            store.getState().phase === 'boot' ? greetOnStartup(greeting) : false,
          )
        : Promise.resolve(false)
      // The greeting screen holds while he speaks and the checklist resolves,
      // and the working screen comes once the start-up itself is done.
      await sleep(GREET_SCREEN_MS)
      await warming
      store.getState().setConnected(connectedLabels())
    }
    store.getState().setVoice(currentVoiceName())

    // The analyser is what makes the reactor pulse with your voice. It needs a
    // getUserMedia stream; speech recognition does not, and gets its own. So a
    // failure here costs the animation and nothing else — saying "voice input
    // is unavailable" was both alarming and untrue.
    try {
      if (owner.owns()) await startAnalyser()
    } catch {
      console.warn(
        '[jarvis] no microphone stream — the reactor will not pulse with your ' +
          'voice. Speech recognition is unaffected.',
      )
    }

    // Ask the bridge which speech engines exist before the loop starts, so the
    // first turn already uses the bridge's voice when it has one, and text on the
    // screen when it does not — no flag, no reload.
    const voiceCaps = await probeCapabilities()
    // Again, now that the bridge has said whether it speaks: the label set
    // above could only name the browser voice.
    store.getState().setVoice(currentVoiceName())
    // And the checklist follows this answer — the one the voice loop runs on.
    if (voiceCaps.ttsEngine) step('voice', 'ok')
    else step('voice', 'warn', NO_VOICE_STEP)

    // One voice loop, started once, running until the page closes. A loop
    // that could not hear at all is said so, with the way to start it again.
    // Another tab with the microphone: no loop here until this one is used.
    if (owner.owns()) {
      noteVoiceStart('boot')
      const loop = await voiceSlot.current!.start()
      if (!loop.ok()) {
        store.getState().setError(withRetry(store.getState().error))
        requestMicTap()
      }
    } else store.getState().setMicElsewhere(true)

    // The voice loop is up: the start-up is done. Marked before the phase
    // changes, so the boot screen fades out showing it.
    step('launch', 'ok')
    store.getState().setPhase('dormant')

    // He has introduced himself, so the next move is the user's: once the
    // greeting has been heard to the end, open the microphone for them to
    // speak without his name, as after any answer. Not while it is still
    // playing — in command mode the microphone would take his own voice as the
    // question — and not if it was cut off, or if he has been woken some other
    // way in the meantime.
    const stillDormant = () => store.getState().phase === 'dormant'
    void greeted.then((finished) => {
      if (finished && stillDormant()) void listenWhenReady(AWAIT_SPEECH_MS, stillDormant)
    })
  }

  // -- clap to start --------------------------------------------------------

  /**
   * A clap brings him up, as an alternative to the button.
   *
   * Only while the ignition screen is showing, and torn down the moment he
   * boots — the microphone is about to belong to the voice loop, and two
   * analysers arguing over the same stream is how you get an assistant that
   * hears half of what you say.
   *
   * Deliberately silent about failure. If the microphone is refused, or has not
   * been granted yet, the button is still right there; announcing an error
   * about a feature nobody asked for would be worse than quietly doing without.
   *
   * Not in the panel's emblem, which has no ignition screen, and not while
   * another tab has the microphone: this one does not open it to listen for
   * claps either.
   */
  // Whether a model can answer, from the bridge: so the page says it before anyone asks, and goes back to normal by itself.
  useEffect(() => {
    let gone = false
    const look = async () => {
      const why = await probeModel()
      if (!gone && why !== undefined) store.getState().setModelDown(why)
    }
    void look()
    const timer = window.setInterval(() => void look(), MODEL_PROBE_MS)
    return () => {
      gone = true
      window.clearInterval(timer)
      // the background-result notices' timer, started at boot
      noticeStop.current?.()
    }
  }, [])

  useEffect(() => {
    if (phase !== 'offline' || EMBEDDED) return
    let live: { stop: () => void } | null = null
    let gone = false
    void owner.elsewhere().then((taken) => {
      if (gone || taken) return
      void listenForClap(() => {
        if (!gone) void powerOn()
      }).then((l) => {
        if (gone) l.stop()
        else live = l
      })
    })
    return () => {
      gone = true
      live?.stop()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase])

  // -- level pump + keys ----------------------------------------------------

  useEffect(() => {
    let raf = 0
    mounted.current = true

    // The record of the conversation, in the console: every phase change with
    // the turn it belongs to, next to the floor's own events.
    const unsubscribe = useStore.subscribe((s, prev) => {
      if (s.phase !== prev.phase) floor.log('phase', { from: prev.phase, to: s.phase })
    })
    ;(window as unknown as Record<string, unknown>).__floor = {
      events: floor.events,
      stats: floor.stats,
      turn: floor.turn,
      asking: floor.asking,
      live: floor.live,
    }

    // Mounted again on a page that is already powered (a hot reload): the
    // unmount stopped the voice loop, so bring the one loop back — if the
    // microphone is still this tab's.
    const powered = store.getState().phase
    if (powered !== 'offline' && powered !== 'boot' && owner.owns()) {
      noteVoiceStart('recover')
      void voiceSlot.current?.start()
    }

    let pumped = performance.now()
    const pump = () => {
      const st = store.getState()
      // While speaking, follow JARVIS's own output rather than the mic, so the
      // orb lip-syncs instead of reacting to room noise.
      const spk = floor.current()
      const his = st.phase === 'speaking' && spk
      const lvl = his ? spk.level() : micLevel()
      st.setLevel(lvl)
      // The same choice for the wave round the logo — and only real analyser
      // data: a voice without one leaves it flat (lib/voiceSpectrum).
      const now = performance.now()
      pumpSpectrum(his ? readOutput : micSpectrum, Math.min(0.05, (now - pumped) / 1000))
      pumped = now
      raf = requestAnimationFrame(pump)
    }
    pump()

    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return

      // V auditions the next British voice installed on this machine. Which
      // ones exist varies per Mac, so hearing them beats trusting a ranking.
      // Bare V only — ⌘V and ⌃V are paste, and swallowing those was rude.
      if (
        e.key === 'v' &&
        !e.repeat &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        e.preventDefault()
        const name = cycleVoice()
        store.getState().setVoice(name)
        const demo = floor.claim(() => createSpeaker(), 'voice-demo')
        const shown = name.replace(/\(.*?\)/g, '').trim()
        demo.say(
          LANG === 'ru'
            ? `Голос: ${shown}. К вашим услугам, сэр.`
            : `Voice set to ${shown}. At your service, sir.`,
        )
        void demo.end().then(() => floor.release(demo))
        return
      }

      // G puts the camera on and starts tracking hands. Off by default and
      // never implicit: a webcam that turns itself on because an interface
      // thought it might be useful is not a trade anyone agreed to.
      if (e.key === 'g' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        const on = store.getState().gestures
        if (on) {
          hands.disableHands()
          store.getState().setGestures(false)
        } else {
          store.getState().setError(null)
          void hands
            .enableHands()
            .then(() => store.getState().setGestures(true))
            .catch((err: Error) => {
              store.getState().setGestures(false)
              store
                .getState()
                .setError(
                  err?.name === 'NotAllowedError'
                    ? 'Camera access denied — gesture control is unavailable.'
                    : `Gesture control failed to start: ${err?.message ?? err}`,
                )
            })
        }
        return
      }

      // T speaks a fixed line, bypassing the wake word, the recogniser and the
      // model entirely. When "I can't hear him" is the report, this is the one
      // keypress that separates a broken voice engine from a broken voice loop
      // — and it prints the verdict rather than making you infer it.
      if (e.key === 't' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        const t = floor.claim(() => createSpeaker(), 'audio-test')
        t.say(
          LANG === 'ru'
            ? 'Проверка звука. Если вы это слышите, синтез речи работает, сэр.'
            : 'Audio test. If you can hear this, speech output is working, sir.',
        )
        void t.end().then(() => {
          floor.release(t)
          const d = (window as unknown as Record<string, Record<string, unknown>>).__tts
          console.info('[jarvis] audio test →', d)
          if (d && d.started === 0 && d.rescued === 0) {
            store.getState().setError(
              `No sound produced. engine=${d.engine} voice=${d.voice} error=${d.lastError || 'none'}`,
            )
          }
        })
        return
      }

      // Escape stands the whole thing down — the one thing the old build had
      // no key for at all.
      if (e.key === 'Escape') {
        e.preventDefault()
        if (store.getState().phase !== 'offline') goDormant('escape')
        return
      }

      // Space starts a turn without the wake word. Worth using while filming so
      // a missed wake word doesn't cost a take.
      if (e.code !== 'Space' || e.repeat) return
      e.preventDefault()
      talk()
    }
    window.addEventListener('keydown', onKey)

    /**
     * A press or a key anywhere on his page is this tab being used: the
     * microphone comes here from any other JARVIS that had it (micOwner.ts).
     * In the panel's emblem the panel's presses arrive as messages instead.
     */
    const onUse = () => {
      const phase = store.getState().phase
      if (phase === 'offline' || phase === 'boot' || owner.owns()) return
      // Inside the press, before the claim's awaits: the audio the restart needs.
      primeCapture()
      void owner.claim()
    }
    if (!EMBEDDED) {
      window.addEventListener('pointerdown', onUse, true)
      window.addEventListener('keydown', onUse, true)
    }

    return () => {
      mounted.current = false
      unsubscribe()
      cancelAnimationFrame(raf)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onUse, true)
      window.removeEventListener('keydown', onUse, true)
      clearIdle()
      if (voicePoll.current) clearInterval(voicePoll.current)
      // The loop, the voice and any question in flight go with the page —
      // a loop still starting is stopped the moment it arrives.
      voiceSlot.current?.stop()
      floor.supersede('unmount')
      // The camera must not outlive the page that turned it on.
      hands.disableHands()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // -- coming back: lock screen, background, back-forward cache, network ------

  /**
   * See lifecycle.ts. The page coming back checks the microphone and the
   * bridge and repairs only what is broken; the phase, the wake word and the
   * stop word are the loop's as before. A burst of returns is one recovery
   * (createRecoveryGate), and a stream that keeps dying is not reopened in a
   * loop — after a few tries, or where the browser has not said the microphone
   * is allowed, a touch on the page restarts it, so the request for the
   * microphone comes from the user. The touch only restarts: it does not open
   * the microphone for a question, and taps on buttons and panels are theirs.
   */
  useEffect(() => {
    let gone = false
    const restarts: number[] = []
    let tapArmed: (() => void) | null = null
    /** The message on screen when the tap was asked for, so it can be cleared once heard again. */
    let tapMessage: string | null = null

    const disarmTap = () => {
      tapArmed?.()
      tapArmed = null
    }

    /** The loop back on a live stream, without waking him: the user only asked for the microphone. */
    const quietRestart = async () => {
      // Another tab's microphone: taking it back is a press, not this.
      if (!owner.owns()) return
      if (!micAlive()) {
        voiceSlot.current?.stop()
        releaseMic()
      }
      noteVoiceStart('tap')
      const v = await voiceSlot.current?.start()
      if (gone) return
      if (v && !v.ok()) armTap()
      else {
        clearTapMessage()
        void startAnalyser().catch(() => {})
      }
    }

    const armTap = () => {
      if (tapArmed) return
      tapArmed = armTapOnce(window, () => {
        tapArmed = null
        // In the touch itself, before any await: the audio the restart needs
        // is started while the browser still counts the gesture.
        primeCapture()
        void quietRestart()
      })
      // A message that already names the cause (and says to tap) stays; the
      // general one is shown only when nothing is.
      if (!store.getState().error) store.getState().setError(RETRY_MIC)
      tapMessage = store.getState().error
    }
    /** Clears what armTap left on screen, once the microphone is back. */
    const clearTapMessage = () => {
      const shown = store.getState().error
      if (shown && (shown === RETRY_MIC || shown === tapMessage)) store.getState().setError(null)
      tapMessage = null
    }

    const recover = async (reasons: ShowReason[]) => {
      const phase = store.getState().phase
      if (gone || phase === 'offline' || phase === 'boot') return
      if (usingBridge) reconnectNow()
      const plan = planRecovery({
        visible: document.visibilityState !== 'hidden',
        micAlive: micAlive(),
        voiceOk: voice()?.ok() ?? false,
        permission: await micPermission(),
        recentRestarts: recentCount(restarts, Date.now()),
      })
      floor.log('voice:recover', { reason: reasons.join('+'), plan })
      // The bridge above is mended either way; the microphone only where it is this tab's.
      if (!owner.owns()) return
      if (plan === 'tap') armTap()
      if (plan !== 'restart' || gone) return
      restarts.push(Date.now())
      // The loop may call itself working while it is fed a dead stream, so
      // it is replaced, not asked: stop it, let the stream go, start again.
      voiceSlot.current?.stop()
      releaseMic()
      // No touch behind this one: if the phone will not start the audio, the
      // capture says so within AUDIO_START_MS and the page asks for a touch.
      noteVoiceStart('recover')
      const v = await voiceSlot.current?.start()
      if (gone) return
      if (v && !v.ok()) armTap()
      else {
        disarmTap()
        clearTapMessage()
        // The pulse follows the new stream; without it the orb only goes still.
        void startAnalyser().catch(() => {})
      }
    }

    // One recovery at a time, and one for a burst of returns.
    const gate = createRecoveryGate(recover)
    const unwatch = watchLifecycle({
      doc: document,
      win: window,
      onShow: (reason) => gate.schedule(reason),
      onHide: () => {
        // Frozen or unloaded: a frozen page cannot use the microphone, and on
        // return it is reopened by recover() through pageshow.
        voiceSlot.current?.stop()
        releaseMic()
      },
    })
    // The start-up, a failed retry or a refusing recogniser ask for a touch here.
    const onTapRequest = () => armTap()
    window.addEventListener(MIC_TAP, onTapRequest)
    // A press in the panel around the emblem is that touch (the audio was primed in it).
    const onTapNow = () => {
      if (!tapArmed) return
      disarmTap()
      void quietRestart()
    }
    window.addEventListener(MIC_TAP_NOW, onTapNow)
    return () => {
      gone = true
      gate.close()
      unwatch()
      disarmTap()
      window.removeEventListener(MIC_TAP, onTapRequest)
      window.removeEventListener(MIC_TAP_NOW, onTapNow)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // -- the panel's emblem ------------------------------------------------------

  /**
   * In the Юг-Трансфер panel (embed.ts) there is no ignition screen and no
   * keyboard of his own: he starts as soon as the frame loads, and the panel
   * tells him what the user does. Messages from anywhere but the panel on this
   * same site are ignored.
   */
  useEffect(() => {
    if (!EMBEDDED) return
    const onMessage = (e: MessageEvent) => {
      if (e.source !== window.parent || e.origin !== location.origin) return
      const command = panelCommand(e.data)
      if (!command) return
      const phase = store.getState().phase
      if (command === 'gesture') {
        // A press in the panel: a press in this frame too, for the browser
        // (same site). The audio it held is started inside it, the
        // microphone comes to this tab, and a restart waiting for a touch runs.
        primeCapture()
        void sfx.unlockAudio()
        if (phase !== 'offline' && phase !== 'boot' && !owner.owns()) void owner.claim()
        window.dispatchEvent(new Event(MIC_TAP_NOW))
        return
      }
      // The emblem itself. A bridge that is down is dialled now; a press that
      // has just taken the microphone back stops there — the next one talks.
      if (store.getState().link === 'down') {
        reconnectNow()
        return
      }
      if (phase !== 'offline' && phase !== 'boot' && !owner.owns()) return
      talk()
    }
    window.addEventListener('message', onMessage)
    // From his own page in this tab, the microphone was this tab's: take it at
    // once. Otherwise only when no other JARVIS has it; a press brings it here.
    void powerOn(async () => {
      if (HANDOFF || !(await owner.elsewhere())) await owner.claim()
    })
    return () => window.removeEventListener('message', onMessage)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (EMBEDDED) return <EmbedCore />

  return (
    <>
      <ErrorBoundary scope="scene">
        <Scene />
      </ErrorBoundary>
      <VoiceWaves />
      <Hud />
      {PANEL_BASE && <PanelOverlay base={PANEL_BASE} />}
      <Boot />
      <Diagnostics />
      <MemoryReview />
      <Ignition onStart={() => void powerOn()} />
    </>
  )
}
