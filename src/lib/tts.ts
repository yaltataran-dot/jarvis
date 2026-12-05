import {
  BACKEND,
  TTS_ENGINE,
  KOKORO_VOICE,
  BRIDGE_HTTP_URL,
  LANG,
} from '../config'
import * as kokoro from './kokoro'
import { bridgeAnswered, caps } from './capabilities'
import { scenePace, SPEECH_HOLD_MS } from './renderPace'
import { prepareForSpeech, splitForVoice } from './speechText'
import { createVoiceLines, failureOfStatus, type LineAttempt } from './voiceLine'
import { takeSentences } from './sentences'
import { screenWake } from './screenWake'
import { fold, publishOutput, TOP_BIN_256 } from './voiceSpectrum'

/** After a whole answer has been said, before the screen may sleep: covers the step to the next answer. */
export const BETWEEN_ANSWERS_MS = 1500
/**
 * A speaker whose queue ran dry before its answer was over: a pause mid-answer
 * — a search, a slow next sentence — during which the screen stays on.
 *
 * Not the normal way a speaker lets go. Every answer's speaker is ended by its
 * turn (spk.end()) or cancelled (a stop, a superseding question, or a failed
 * turn's floor release, which cancels it), and a turn itself fails after
 * TURN_LIMIT_MS (180 s) in bridge.ts. This only catches a speaker nothing ever
 * ends, so it sits above that limit: no real answer is cut short by it. It was
 * 45 s, which let the screen dim in a long search mid-answer.
 */
export const QUIET_SPEAKER_MS = 200_000

/**
 * Speech output.
 *
 * The browser's own speechSynthesis is the default because it is by far the
 * fastest thing available: it runs on-device, so there is no request, no
 * generation wait and no download — speech starts on the next frame. A cloud
 * voice sounds better but costs a few hundred milliseconds per sentence, and in
 * conversation that gap is much more noticeable than the timbre.
 *
 * Either way, text is cut at sentence boundaries as it streams in and spoken a
 * sentence at a time, so JARVIS starts talking while Claude is still writing.
 *
 * The queue is an explicit array with a single pump rather than a promise
 * chain. A chain cannot be cut: cancelling mid-sentence left the chain's tail
 * unresolved forever, which wedged the whole assistant. An array can simply be
 * emptied.
 */

type Speaker = {
  /** Feed streamed text in. Complete sentences are spoken as they appear. */
  push: (delta: string) => void
  /** Speak a phrase ahead of anything still queued. Used for filler like
   *  "Working on it, sir" while a tool runs. */
  say: (text: string) => void
  /** No more text coming — flush the remainder and resolve when audio ends. */
  end: () => Promise<void>
  /** Cut it off mid-sentence (barge-in). Always settles `end()`. */
  cancel: () => void
  /** 0..1 output loudness for the visualiser. */
  level: () => number
}

// ---------------------------------------------------------------------------
// What he is saying right now
// ---------------------------------------------------------------------------

let speaking = ''
let recent = ''
let recentUntil = 0

/** Recognition lags the speakers by a few hundred milliseconds, so a sentence
 *  keeps arriving at the microphone well after it has finished playing. The
 *  check that matters runs later still — after the recogniser's own lag, the
 *  900ms silence endpoint and the assembler's settle, 1.2–2.4s after he stops —
 *  and 1800 let the echo of a finished answer through as a new question. */
const ECHO_TAIL_MS = 3000

/**
 * Why you cannot hear him.
 *
 * Published on `window.__tts`. Speech has exactly four ways to fail silently —
 * the engine never started, the OS voice errored, every line was cancelled by
 * a barge-in, or nothing was ever queued — and from outside the page they are
 * indistinguishable. This tells them apart at a glance.
 */
export const diag = {
  engine: 'system' as 'system' | 'kokoro' | 'piper' | 'yandex',
  /** Utterances handed to an engine — the OS voice or an audio element. */
  spoken: 0,
  /**
   * Of those, how many actually began producing sound.
   *
   * Counted for EVERY engine, which it did not used to be: this was incremented
   * only in speakNative's onstart, so on the bridge-voice path — the good path,
   * the one a configured machine actually uses — it stayed at zero forever.
   * The diagnostics panel reads this to decide whether he is audible at all, so
   * a working cloud voice reported "no sound produced", and the T self-test
   * raised that as an error on screen. The verdict has to be about sound, not
   * about which code path produced it.
   */
  started: 0,
  /** Genuine engine failures, excluding deliberate cancels. */
  failures: 0,
  /** Last SpeechSynthesis error code, e.g. 'synthesis-failed'. */
  lastError: '',
  /** Set once the OS voice has proved unusable; the cloud voice takes over. */
  nativeBroken: false,
  /** Sentences rescued by the bridge's speech proxy. */
  rescued: 0,
  voice: '',
  lastText: '',
  /** Speakers cut off mid-answer. */
  cuts: 0,
  /** Lines left unspoken, their words on the screen: the voice could not make them. */
  unspoken: 0,
  /**
   * The last cut, as it found the speaker: whether sound was coming out (an
   * audio element or the OS voice), and how many sentences were waiting and
   * thrown away with the unspoken rest of the stream.
   */
  lastCut: { playing: false, dropped: 0 },
}

if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__tts = diag
}

/**
 * Once the OS voice has failed, stop asking it.
 *
 * A broken system voice is not a transient condition — it fails identically on
 * every sentence — so retrying it per line would make the whole answer stutter
 * through the same dead path. After the first real failure everything routes to
 * the bridge's speech proxy instead (Yandex, or Piper behind it).
 */
let nativeBroken = false

export type VoiceNotice = 'main' | 'silent'
let voiceListener: ((n: VoiceNotice) => void) | null = null
let lastNotice: VoiceNotice = 'main'
/** That a line is unspoken is said on the screen, and so is the voice coming back. */
export function onVoiceNotice(fn: (n: VoiceNotice) => void) {
  voiceListener = fn
}
function notifyVoice(n: VoiceNotice) {
  // 'silent' every time: each new question clears the note from the screen, and the outage may still be on.
  if (n === 'main' && lastNotice === 'main') return
  lastNotice = n
  voiceListener?.(n)
}

/** The one voice of a page with a bridge (voiceLine.ts). Shared by every speaker, so an outage is known to the next answer. */
const voiceLines = createVoiceLines({
  attempt: (text, signal) => askBridgeForLine(text, signal),
  onUp: () => notifyVoice('main'),
  discard: (url) => URL.revokeObjectURL(url),
})

let speakingAt = 0

/** When the current sentence started, or 0 if nothing is being spoken. The
 *  voice loop uses this to refuse to interrupt him in his own first syllable. */
export function speakingSince(): number {
  return speaking ? speakingAt : 0
}

/**
 * How long after his last sound the microphone still counts as hearing him.
 *
 * Covers the gap between two sentences of one answer (a few tens of ms to a
 * quarter second), the room's own tail, and the recogniser's lag in reporting
 * what it heard — long enough that nothing he said lands as a command, short
 * enough that a reply right after him is not lost.
 */
const AUDIBLE_GUARD_MS = 700
let audibleUntil = 0
/** When his last sentence stopped sounding, or 0 if he has not spoken yet. */
let quietSince = 0

/**
 * When his last sound ended. The voice loop compares it with the start of its
 * recogniser session: a session that began after it cannot have heard him, so
 * the guard above is not needed for it — see voice.ts.
 */
export function lastSoundEnded(): number {
  return quietSince
}

function setSpeaking(text: string) {
  if (text) {
    speaking = text
    speakingAt = Date.now()
    return
  }
  audibleUntil = Date.now() + AUDIBLE_GUARD_MS
  if (speaking) {
    quietSince = Date.now()
    // The whole recent answer, not just its last sentence: the recogniser hands
    // the echo back as one phrase spanning several sentences, and matched
    // against the last one alone it scored as something new.
    const still = Date.now() < recentUntil ? recent : ''
    // 800, not 400: each sentence is now held in both its written and spoken
    // forms, so the same span of answer takes about twice the characters.
    recent = `${still} ${speaking}`.trim().slice(-800)
    recentUntil = Date.now() + ECHO_TAIL_MS
  }
  speaking = ''
}

/**
 * What the microphone is likely to be hearing from the speakers right now.
 *
 * The voice loop reads this to recognise itself: the mic stays open while he
 * talks, so it hears every word he says and would otherwise treat his own
 * answer as a barge-in. Includes a short tail of the previous sentence,
 * because the gap between two sentences is exactly when the echo of the first
 * one lands. See `isEcho` in voice.ts.
 */
export function speakingNow(): string {
  const tail = Date.now() < recentUntil ? recent : ''
  return `${speaking} ${tail}`.trim()
}

/**
 * Is he audible right now — speaking, or within AUDIBLE_GUARD_MS of having
 * stopped?
 *
 * The voice loop treats this as "the microphone is hearing the speakers": it
 * takes no commands while it is true, only a standalone stop. The text match
 * in isEcho could not be relied on for that — Chrome's recogniser hears the
 * speakers with no echo cancellation and garbles synthetic speech enough that
 * his own answer scored as new words, came back as a question, and he answered
 * himself in a loop.
 */
export function speechActive(): boolean {
  return speaking !== '' || Date.now() < audibleUntil
}

// Sentence boundaries live in sentences.ts.

// ---------------------------------------------------------------------------
// Voice selection
// ---------------------------------------------------------------------------

const VOICE_PREF_KEY = 'jarvis.voice'

/**
 * Rank installed voices by how close they are to the character: a British
 * male, low and level, not a novelty voice.
 *
 * The big win on macOS is the Enhanced/Premium variant of Daniel. The stock
 * "Daniel" is a compact voice from a decade ago and sounds it; the Enhanced
 * download is free (System Settings → Accessibility → Spoken Content → System
 * Voice → Manage Voices) and once installed it appears here automatically.
 */
function score(v: SpeechSynthesisVoice): number {
  if (LANG === 'ru') return scoreRussian(v)
  const n = v.name.toLowerCase()
  let s = 0

  // The macOS British male, and the closest thing to the character available
  // without leaving the machine.
  if (n.startsWith('daniel')) s += 100
  else if (n.includes('google uk english male')) s += 85
  else if (/\b(oliver|arthur|jamie|malcolm)\b/.test(n)) s += 80
  // Newer macOS en-GB male voices — casual, but serviceable.
  else if (/\b(reed|rocko|eddy)\b/.test(n)) s += 40

  // Higher-quality variants of whatever matched above.
  if (n.includes('premium')) s += 30
  else if (n.includes('enhanced')) s += 20

  if (/en[-_]gb/i.test(v.lang)) s += 25
  else if (/^en/i.test(v.lang)) s += 5

  // Voices that clearly aren't a butler.
  if (/grandma|grandpa|bubbles|jester|bells|boing|whisper|zarvox|superstar|trinoids|wobble|bahh|organ|cellos|bad news|good news/.test(n)) {
    s -= 200
  }
  // Female-presenting names across the English sets.
  if (/\b(flo|sandy|shelley|kate|serena|fiona|moira|karen|tessa|samantha|zoe|allison|ava|susan)\b/.test(n)) {
    s -= 60
  }

  return s
}

/**
 * The Russian ranking. There are few Russian voices on any machine, so every
 * one of them is usable — reading Russian in the right language matters far
 * more than the timbre. Male first, for the character, then the rest:
 *
 *   Microsoft Dmitry Online (Natural) — Edge's neural voice, the best on Windows
 *   Microsoft Pavel                   — the installed Windows voice (language pack)
 *   Google русский                    — Chrome's online voice
 *   Microsoft Svetlana / Irina        — female, but Russian
 */
function scoreRussian(v: SpeechSynthesisVoice): number {
  if (!/^ru/i.test(v.lang)) return -1000
  const n = v.name.toLowerCase()
  let s = USABLE
  if (n.includes('dmitry')) s += 60
  else if (n.includes('pavel')) s += 45
  else if (n.includes('google')) s += 30
  else if (n.includes('svetlana')) s += 20
  else if (n.includes('irina')) s += 10
  if (n.includes('natural')) s += 20
  return s
}

/** Only voices that scored on a name match, not merely on being English —
 *  otherwise the picker cycles through a dozen US novelty voices. */
const USABLE = 40

/** The voice language that matches LANG. Anything else would read Russian
 *  text as gibberish, or English text with a Russian accent. */
const VOICE_LANG = LANG === 'ru' ? /^ru/i : /^en/i

/** Best-first list of usable voices — also what the voice picker cycles. */
export function candidateVoices(): SpeechSynthesisVoice[] {
  return speechSynthesis
    .getVoices()
    .filter((v) => VOICE_LANG.test(v.lang))
    .map((v) => ({ v, s: score(v) }))
    .filter((x) => x.s >= USABLE)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.v)
}

let cachedVoice: SpeechSynthesisVoice | null | undefined

function pickVoice(): SpeechSynthesisVoice | null {
  if (cachedVoice !== undefined) return cachedVoice
  const all = speechSynthesis.getVoices()
  if (!all.length) return null // not loaded yet — try again next utterance

  // Honour an explicit choice made with the voice picker. A saved name that no
  // longer resolves is dropped rather than left to resurrect itself silently
  // if that voice is ever reinstalled.
  const saved = localStorage.getItem(VOICE_PREF_KEY)
  if (saved) {
    // A voice picked in the other language mode is not a choice for this one.
    const hit = all.find((v) => v.name === saved && VOICE_LANG.test(v.lang))
    if (hit) return (cachedVoice = hit)
    localStorage.removeItem(VOICE_PREF_KEY)
  }

  cachedVoice = candidateVoices()[0] ?? all.find((v) => VOICE_LANG.test(v.lang)) ?? null
  return cachedVoice
}

/** What the HUD should show. Reports the engine actually in use rather than
 *  always naming a speechSynthesis voice that a cloud or neural engine has
 *  quietly replaced. */
export function currentVoiceName(): string {
  if (caps().ttsEngine === 'piper') return piperLabel(piperVoice())
  if (caps().ttsEngine === 'yandex') return 'Yandex'
  if (caps().tts) return 'Piper'
  if (BACKEND === 'bridge') return LANG === 'ru' ? 'Только текст' : 'Text only'
  if (TTS_ENGINE === 'kokoro' && !kokoro.isUnavailable()) {
    return KOKORO_VOICE.replace(/^bm_/, '')
  }
  return pickVoice()?.name ?? 'default'
}

// ---------------------------------------------------------------------------
// Piper voices (the bridge's local neural engine)
// ---------------------------------------------------------------------------

const PIPER_PREF_KEY = 'jarvis.piperVoice'

/** Speaker names in the voice ids, as they should be read out and shown. */
const PIPER_NAMES: Record<string, string> = {
  ruslan: 'Руслан',
  dmitri: 'Дмитрий',
  denis: 'Денис',
  irina: 'Ирина',
}

/** "ru_RU-ruslan-medium" → "Руслан (Piper)". */
function piperLabel(id: string | null): string {
  if (!id) return 'Piper'
  const speaker = id.split('-')[1] ?? id
  const name = LANG === 'ru' ? (PIPER_NAMES[speaker] ?? speaker) : speaker
  return `${name} (Piper)`
}

function piperVoice(): string | null {
  const { voices, voice } = caps()
  try {
    const saved = localStorage.getItem(PIPER_PREF_KEY)
    if (saved && voices.includes(saved)) return saved
  } catch {
    /* storage blocked — the bridge default stands */
  }
  return voice ?? voices[0] ?? null
}

/** Step to the next candidate — lets you audition voices on your own machine
 *  rather than trusting a ranking to be right about how they sound. */
export function cycleVoice(): string {
  if (caps().ttsEngine === 'piper') {
    const { voices } = caps()
    if (!voices.length) return piperLabel(null)
    const i = voices.indexOf(piperVoice() ?? '')
    const next = voices[(i + 1) % voices.length]
    try {
      localStorage.setItem(PIPER_PREF_KEY, next)
    } catch {
      /* the choice lasts until reload */
    }
    return piperLabel(next)
  }
  // The bridge's voice is the voice: the browser's list is not a choice here.
  if (BACKEND === 'bridge') return currentVoiceName()
  const list = candidateVoices()
  if (!list.length) return 'default'
  const now = pickVoice()
  const i = list.findIndex((v) => v.name === now?.name)
  const next = list[(i + 1) % list.length]
  localStorage.setItem(VOICE_PREF_KEY, next.name)
  cachedVoice = next
  return next.name
}

// Voices load asynchronously in Chrome; the first call usually returns nothing.
if (typeof speechSynthesis !== 'undefined') {
  speechSynthesis.addEventListener('voiceschanged', () => {
    cachedVoice = undefined
    pickVoice()
  })
  pickVoice()
}

// ---------------------------------------------------------------------------
// Shared output analyser
// ---------------------------------------------------------------------------

/**
 * One AudioContext for every sentence ever spoken.
 *
 * Blink caps a document at roughly six concurrent hardware contexts. Building
 * one per sentence and never closing it meant the visualiser died partway
 * through the first long answer, silently, because the constructor throw was
 * caught and ignored.
 */
let outCtx: AudioContext | null = null

function outputContext(): AudioContext | null {
  try {
    if (!outCtx) outCtx = new AudioContext()
    if (outCtx.state === 'suspended') void outCtx.resume()
    return outCtx
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------

/**
 * Nudge the delivery toward JARVIS's cadence.
 *
 * speechSynthesis ignores SSML, so punctuation is the only prosody control
 * available — the engine pauses on commas and full stops. Making sure the
 * vocative "sir" is always set off by a comma buys the small beat before it
 * that does most of the characterisation.
 */
function shape(text: string): string {
  return (
    text
      // Models leak markdown even when told not to, and a synthesiser will
      // happily read "https colon slash slash" out loud. Strip the syntax and
      // keep the words.
      .replace(/^\s*Sources?:.*$/gim, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // [label](url) -> label
      // Stop before trailing punctuation, so "See https://x.com." keeps the
      // full stop that ends the sentence rather than having it eaten.
      .replace(/https?:\/\/[^\s]*[^\s.,;:!?)\]]/g, '')
      .replace(/[*_`#>]+/g, '')
      .replace(/^\s*[-•]\s+/gm, '')
      // The vocative wants its comma — that small beat before "sir" does most
      // of the characterisation. Anchored to a following pause or end of line
      // so the honorific is left alone: "Sir Isaac Newton" is not a vocative.
      .replace(/([^,\s])\s+(sir|сэр)(\s*[.,!?;:]|\s*$)/giu, '$1, $2$3')
      .replace(/\s+/g, ' ')
      .trim()
  )
}

/** Markdown off, then the text made speakable — see speechText.ts. */
const forSpeech = (text: string) => prepareForSpeech(shape(text), LANG)

type Item = {
  text: string
  /**
   * What the microphone may hear back, for the echo filter: the spoken form
   * and the written one together. The recogniser writes his "шестьдесят
   * километров в час" back as "60 км/ч", and matched against the spoken form
   * alone that echo looked like something new.
   */
  heard: string
  /** Generation starts one sentence ahead, not all at once. */
  audio?: Promise<string | null> | null
  /** No sound is on its way for this line (yet): it must not count as him speaking, or the microphone stays shut. */
  quiet?: boolean
}

/**
 * How a speaker delivers. 'normal' is every answer. 'announce' is the start-up
 * greeting: the bridge renders it with livelier piper settings (see STYLES in
 * bridge/piper.mjs) and it plays through announceChain below.
 */
export type SpeechStyle = 'normal' | 'announce'

/**
 * Presence for the start-up greeting — the difference between a voice in the
 * room and a voice coming on: rumble cut, a little chest, a lift where the
 * consonants live, a compressor holding it level and forward, and a short,
 * quiet room behind it. Nothing here changes the words or their timing, so
 * clarity is untouched; the room is a tenth of the signal and under half a
 * second long for the same reason. Web Audio only — no dependency.
 */
let roomImpulse: AudioBuffer | null = null

/** A short decaying noise burst — a small hard room. Made once per page. */
function makeRoom(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  const length = Math.floor(ctx.sampleRate * seconds)
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate)
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch)
    for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, 3)
  }
  return buffer
}

export function announceChain(ctx: BaseAudioContext, input: AudioNode): AudioNode {
  const rumble = ctx.createBiquadFilter()
  rumble.type = 'highpass'
  rumble.frequency.value = 80
  const chest = ctx.createBiquadFilter()
  chest.type = 'lowshelf'
  chest.frequency.value = 180
  chest.gain.value = 2
  const presence = ctx.createBiquadFilter()
  presence.type = 'peaking'
  presence.frequency.value = 3000
  presence.Q.value = 0.9
  presence.gain.value = 3
  const level = ctx.createDynamicsCompressor()
  level.threshold.value = -22
  level.knee.value = 6
  level.ratio.value = 3
  level.attack.value = 0.003
  level.release.value = 0.15
  const makeup = ctx.createGain()
  makeup.gain.value = 1.3

  roomImpulse ??= makeRoom(ctx, 0.45)
  const room = ctx.createConvolver()
  room.buffer = roomImpulse
  const wet = ctx.createGain()
  wet.gain.value = 0.1
  const out = ctx.createGain()

  input.connect(rumble)
  rumble.connect(chest)
  chest.connect(presence)
  presence.connect(level)
  level.connect(makeup)
  makeup.connect(out)
  makeup.connect(room)
  room.connect(wet)
  wet.connect(out)
  return out
}

export function createSpeaker(options: { style?: SpeechStyle } = {}): Speaker {
  const style: SpeechStyle = options.style ?? 'normal'
  const queue: Item[] = []
  let buffer = ''
  let cancelled = false
  let outLevel = 0
  let pumping = false

  let currentAudio: HTMLAudioElement | null = null
  let nativeInFlight = false
  /** The sentence this speaker has put in `speaking`, while it is there. */
  let saying = ''
  /** Ends every request of this speaker at a stop: nothing asked for by a cut answer is ever played. */
  const requests = new AbortController()
  let drained: Array<() => void> = []

  const settleDrained = () => {
    const waiting = drained
    drained = []
    for (const r of waiting) r()
  }

  /**
   * This answer's claim on the screen (screenWake.ts): taken when the speaker
   * is made — the turn has begun, and the first word can be 20 s away — renewed
   * at every real sound, kept through the pauses between sentences however long
   * the model takes over the next one, and let go once the whole answer has
   * been said, or at once on a stop. `ending` is set by end(): only then is an
   * empty queue the end of the answer rather than a pause in it. Every hold is
   * capped at QUIET_SPEAKER_MS, so a sound whose end never fires cannot keep
   * the screen on for good.
   */
  const wakeOwner = {}
  let ending = false
  screenWake.hold(wakeOwner, QUIET_SPEAKER_MS)
  const soundStarted = () => screenWake.hold(wakeOwner, QUIET_SPEAKER_MS)
  /** The queue ran dry. The end of the answer, or a pause in one that never said it had ended. */
  const queueDry = () => screenWake.letGo(wakeOwner, ending ? BETWEEN_ANSWERS_MS : QUIET_SPEAKER_MS)

  const enqueue = (sentence: string, priority = false) => {
    if (cancelled) return
    // Shape once here so both engines get the same text — stripped markdown,
    // and the comma before "sir" that buys the beat.
    const text = forSpeech(sentence)
    if (!text) return

    const written = shape(sentence)
    const parts = splitForVoice(text)
    const items: Item[] = parts.map((part) => ({ text: part, heard: written === text ? part : `${written} ${part}` }))
    if (priority) {
      // Genuinely ahead of the queue this time. The old `say()` appended to the
      // same chain and only appeared to preempt because it was called when the
      // queue happened to be empty.
      queue.unshift(...items)
    } else {
      queue.push(...items)
    }
    // The sentence that will play next starts generating now, not when the one
    // playing ends. The pump only primed at the moment it moved on, which is
    // fine when the whole answer is queued at once — but Claude streams, so the
    // next sentence nearly always arrives while the current one is already
    // playing, and its generation then waited for the end of playback: a pause
    // the full length of the synthesis after every sentence. Still exactly one
    // ahead — only queue[0] is primed.
    if (pumping) prime(queue[0])
    void pump()
  }

  /** null means: no audio for this line. With a bridge the words stay on the screen; without one the system voice says them. */
  function synthesise(item: Item): Promise<string | null> | null {
    if (BACKEND === 'bridge') {
      // The bridge said it has no speech, or the voice is resting after an outage. The browser's voice does not stand
      // in for it, here or anywhere: one voice or none (voiceLine.ts).
      if ((bridgeAnswered() && !caps().tts) || voiceLines.resting()) {
        item.quiet = true
        return null
      }
      // Recorded at the moment the tier is chosen rather than only when the
      // native voice latches over, so the one field naming the engine stays true.
      diag.engine = caps().ttsEngine ?? 'yandex'
      return voiceLines.fetch(item.text, requests.signal, () => {
        item.quiet = true
        if (saying === item.heard && speaking === item.heard) setSpeaking('')
      })
    }
    if (nativeBroken) return null
    if (TTS_ENGINE === 'kokoro' && !kokoro.isUnavailable()) {
      diag.engine = 'kokoro'
      return kokoro.speak(item.text).catch(() => null)
    }
    diag.engine = 'system'
    return null
  }

  /** Start generating an item's audio if it hasn't begun. */
  const prime = (item: Item | undefined) => {
    if (item && item.audio === undefined) item.audio = synthesise(item)
  }

  async function pump(): Promise<void> {
    if (pumping) return
    pumping = true
    try {
      for (;;) {
        if (cancelled) break
        const item = queue.shift()
        if (!item) break

        prime(item)
        // Exactly one sentence ahead. Priming the whole queue fires every
        // request at once — four parallel cloud POSTs, or four concurrent
        // generations against a single ONNX session.
        prime(queue[0])

        await speakOne(item)
      }
    } finally {
      pumping = false
      if (!cancelled && !queue.length) queueDry()
      if (cancelled || !queue.length) settleDrained()
    }
  }

  async function speakOne(item: Item): Promise<void> {
    if (cancelled) return
    saying = item.heard
    if (!item.quiet) setSpeaking(item.heard)
    try {
      const url = item.audio ? await item.audio : null
      if (cancelled) {
        if (url) URL.revokeObjectURL(url)
        return
      }
      if (url) {
        if (item.quiet) {
          // It came through on another try: from here it is sound again.
          item.quiet = false
          setSpeaking(item.heard)
        }
        await playUrl(url, item.text)
        return
      }
      // With a bridge there is one voice. A line it could not make stays unspoken, its words on the screen.
      if (BACKEND === 'bridge') {
        diag.unspoken++
        notifyVoice('silent')
        return
      }

      // No bridge: the system voice is the voice, for the whole session.
      const spoke = await speakNative(item.text)
      if (spoke || cancelled) return

      // The OS voice produced no sound, and retrying it does not help: stop asking it.
      if (!nativeBroken) {
        nativeBroken = true
        diag.nativeBroken = true
        console.warn('[jarvis] system voice is not producing sound')
      }
    } finally {
      if (speaking === item.heard) setSpeaking('')
      saying = ''
    }
  }

  const speakNative = (text: string) =>
    new Promise<boolean>((resolve) => {
      // Chrome's speechSynthesis wedges after cancel().
      //
      // This is the single most likely reason a whole session goes silent. The
      // engine is a global singleton, `cancel()` can leave its queue in a state
      // where every subsequent speak() is accepted and then never spoken — no
      // error, no events, just silence for the rest of the page's life. Barge-in
      // calls cancel() constantly now that the microphone stays open, so what
      // used to be a rare quirk became the common case.
      //
      // resume() is the documented un-wedge. It is a no-op when nothing is
      // paused, so it is safe to fire before every utterance.
      speechSynthesis.resume()

      const u = new SpeechSynthesisUtterance(text)
      const voice = pickVoice()
      if (voice) u.voice = voice
      // With no matching voice installed, naming the language still lets the
      // browser fall back to whatever it has for it.
      u.lang = voice?.lang ?? (LANG === 'ru' ? 'ru-RU' : 'en-GB')
      // Deliberate, and deliberately invariant — the character's pace does not
      // change with stakes, and that steadiness is most of the effect. This
      // lands around 130 wpm, below the median for film dialogue.
      // …except the start-up greeting, which is meant to sound like switching on.
      u.rate = style === 'announce' ? 1 : 0.92
      // Mid-baritone, and *not* pushed lower for gravitas. The voice is
      // clarity-weighted rather than chest-weighted; dropping it further reads
      // as a film-trailer voiceover, which is the wrong character entirely.
      u.pitch = 0.95

      // speechSynthesis exposes no amplitude, so drive the reactor from a
      // synthetic envelope. It only has to look like speech, not match it.
      let raf = 0
      let t = 0
      const tick = () => {
        t += 0.08
        outLevel =
          0.35 +
          Math.abs(Math.sin(t * 2.1)) * 0.3 +
          Math.abs(Math.sin(t * 5.7)) * 0.2
        raf = requestAnimationFrame(tick)
      }
      tick()

      let done = false
      let started = false
      let watchdog: ReturnType<typeof setTimeout> | null = null
      let keepalive: ReturnType<typeof setInterval> | null = null

      const finish = () => {
        if (done) return
        done = true
        nativeInFlight = false
        if (watchdog) clearTimeout(watchdog)
        if (keepalive) clearInterval(keepalive)
        cancelAnimationFrame(raf)
        // Held rather than zeroed, so the orb doesn't collapse in the gap
        // between two sentences of the same answer.
        outLevel = 0.12
        // The whole point of the boolean: `true` only if sound actually began.
        resolve(started)
      }

      u.onstart = () => {
        started = true
        diag.started++
        diag.lastError = ''
        soundStarted()
        if (watchdog) clearTimeout(watchdog)
        // Chrome stops speaking after roughly fifteen seconds unless the engine
        // is nudged. A pause/resume pair is the standard keepalive and is
        // inaudible; without it long answers cut off mid-sentence.
        keepalive = setInterval(() => {
          if (done) return
          speechSynthesis.pause()
          speechSynthesis.resume()
        }, 5000)
      }
      u.onend = finish
      // Swallowing this was a mistake. When the OS voice fails there is no
      // other signal at all — no exception, no silence you can detect from
      // code — so an unlogged onerror turns a broken voice into an unexplained
      // quiet app, which is exactly the bug that took three attempts to find.
      u.onerror = (e) => {
        const code = String((e as SpeechSynthesisErrorEvent).error ?? 'unknown')
        diag.lastError = code
        // 'interrupted' and 'canceled' are us, cancelling deliberately on a
        // barge-in. Everything else means the engine could not speak.
        if (code !== 'interrupted' && code !== 'canceled') {
          diag.failures++
          console.error(`[jarvis] speech failed (${code}) on voice "${u.voice?.name ?? 'default'}"`)
        }
        finish()
      }

      // If `start` never arrives the engine has swallowed the utterance, and
      // nothing else will ever tell us — no error fires. Un-wedge and try once
      // more; if that also goes nowhere, resolve rather than hang, because a
      // silent sentence is recoverable and a stuck queue is not.
      watchdog = setTimeout(() => {
        if (done || started) return
        console.warn('[jarvis] speech did not start — un-wedging the engine')
        speechSynthesis.cancel()
        speechSynthesis.resume()
        try {
          speechSynthesis.speak(u)
        } catch {
          finish()
          return
        }
        watchdog = setTimeout(() => {
          if (done || started) return
          console.error('[jarvis] speech engine is not responding — switching to the cloud voice')
          diag.failures++
          diag.lastError = diag.lastError || 'no-start'
          finish()
        }, 1500)
      }, 700)
      diag.spoken++
      diag.lastText = text.slice(0, 60)
      diag.voice = u.voice?.name ?? 'default'
      nativeInFlight = true
      speechSynthesis.speak(u)
    })

  const playUrl = (url: string, text: string) =>
    new Promise<void>((resolve) => {
      const audio = new Audio(url)
      currentAudio = audio
      // The generated path is an engine speaking just as much as the OS voice
      // is, so it keeps the same books. `spoken` counts the hand-off, `started`
      // is only incremented once the element reports it is actually playing —
      // see the onplaying handler below.
      diag.spoken++
      diag.lastText = text.slice(0, 60)
      const said = engineOfUrl.get(url)
      engineOfUrl.delete(url)
      if (said) diag.engine = said
      diag.voice =
        diag.engine === 'kokoro'
          ? KOKORO_VOICE
          : diag.engine === 'piper'
            ? piperLabel(piperVoice())
            : diag.engine === 'yandex'
              ? 'Yandex'
              : 'bridge'

      let read: (() => number) | null = null
      let withdraw: (() => void) | null = null
      const ctx = outputContext()
      if (ctx) {
        try {
          const analyser = ctx.createAnalyser()
          analyser.fftSize = 256
          const source = ctx.createMediaElementSource(audio)
          const voiced = style === 'announce' ? announceChain(ctx, source) : source
          voiced.connect(analyser)
          analyser.connect(ctx.destination)
          const bins = new Uint8Array(analyser.frequencyBinCount)
          read = () => {
            analyser.getByteFrequencyData(bins as Uint8Array<ArrayBuffer>)
            let sum = 0
            for (let i = 2; i < bins.length; i++) sum += bins[i]
            return Math.min(1, (sum / (bins.length - 2) / 255) * 3.5)
          }
          // The same frame, for the wave round the logo; `tick` below
          // refreshes `bins` every frame through read().
          withdraw = publishOutput((out) => fold(bins, out, TOP_BIN_256))
        } catch {
          /* the analyser is a nice-to-have */
        }
      }

      let raf = 0
      const tick = () => {
        outLevel = read ? read() : 0.4
        raf = requestAnimationFrame(tick)
      }
      tick()

      let done = false
      const finish = () => {
        if (done) return
        done = true
        scenePace.release()
        cancelAnimationFrame(raf)
        withdraw?.()
        outLevel = 0.12
        URL.revokeObjectURL(url)
        if (currentAudio === audio) currentAudio = null
        resolve()
      }
      // Sound is genuinely coming out. This is the cloud/neural counterpart of
      // SpeechSynthesisUtterance.onstart, and it is what makes the diagnostics
      // verdict — and the T self-test — tell the truth on the premium path.
      audio.onplaying = () => {
        scenePace.release()
        diag.started++
        diag.lastError = ''
        soundStarted()
      }
      audio.onended = finish
      audio.onerror = () => {
        // A decode or network failure on a blob we already hold is rare, but
        // silent when it happens: the sentence simply never plays and the queue
        // moves on. Count it rather than letting it look like nothing was said.
        diag.failures++
        diag.lastError = 'audio-element'
        finish()
      }
      // The one that matters for barge-in: cancel() pauses the element, and a
      // paused element never fires `ended`. Without this the promise never
      // settles and every await behind it hangs for the life of the page.
      audio.onpause = finish
      scenePace.hold(SPEECH_HOLD_MS, performance.now())
      void audio.play().catch((err) => {
        diag.failures++
        diag.lastError = String((err as Error)?.name ?? 'play-rejected')
        finish()
      })
    })

  return {
    say(text) {
      enqueue(text, true)
    },
    push(delta) {
      if (cancelled) return
      buffer += delta

      // Drain every complete sentence sitting in the buffer — see sentences.ts.
      const { sentences, rest } = takeSentences(buffer)
      buffer = rest
      for (const s of sentences) enqueue(s)
    },
    async end() {
      ending = true
      if (buffer.trim()) {
        enqueue(buffer)
        buffer = ''
      }
      if (cancelled) return
      if (!pumping && !queue.length) {
        // Already said in full: start the short wait before the screen may sleep.
        queueDry()
        return
      }
      await new Promise<void>((resolve) => drained.push(resolve))
    },
    cancel() {
      if (cancelled) return
      cancelled = true
      diag.cuts++
      diag.lastCut = {
        playing: Boolean(currentAudio) || nativeInFlight,
        dropped: queue.length + (buffer.trim() ? 1 : 0),
      }
      buffer = ''
      // Whatever was already fetched for the lines thrown away goes with them, and what is on its way is called off.
      for (const item of queue) void item.audio?.then((url) => url && URL.revokeObjectURL(url))
      queue.length = 0
      requests.abort()
      // Keep the echo tail: the words already in the air still have to be
      // recognised and discarded, even though he has stopped adding to them.
      // Only this speaker's own sentence, though: `speaking` is the page's one
      // record of what is audible, and clearing another speaker's sentence
      // opened the microphone to it — he heard himself as a command.
      if (saying && speaking === saying) setSpeaking('')
      saying = ''

      // Only reach for the global cancel if this speaker actually has a native
      // utterance out — speechSynthesis.cancel() is document-wide and would
      // otherwise silence an unrelated speaker mid-word.
      if (nativeInFlight) {
        nativeInFlight = false
        speechSynthesis.cancel()
        // Always pair the cancel with a resume — see the note in speakNative.
        // Leaving the engine cancelled is what silences every later sentence.
        speechSynthesis.resume()
      }
      if (currentAudio) {
        currentAudio.pause()
        currentAudio = null
      }
      outLevel = 0
      // Stopped: the screen goes back to its own timer at once.
      screenWake.letGo(wakeOwner, 0)
      settleDrained()
    },
    level: () => outLevel,
  }
}

/** Which engine really produced the audio behind a blob URL, as /tts said in
 *  x-jarvis-tts. A line that fell back from Yandex to Piper is Piper here, so
 *  the diagnostics name the voice that spoke, not the one that was asked. */
const engineOfUrl = new Map<string, 'yandex' | 'piper'>()

/** The bridge's /tts, which holds the speech credentials: the page never does and calls no speech service itself. One try. */
async function askBridgeForLine(text: string, signal: AbortSignal): Promise<LineAttempt> {
  try {
    const res = await fetch(`${BRIDGE_HTTP_URL}/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // The voice matters only to Piper; Yandex uses the bridge's own.
      body: JSON.stringify({ text, voice: piperVoice(), style: 'normal' }),
      signal,
    })
    if (!res.ok) return failureOfStatus(res.status)
    const said = res.headers.get('x-jarvis-tts')
    const expected = caps().ttsEngine
    // Audio in any voice but the one the bridge named is not played: an older bridge, still running behind this page, could send it.
    if (said && expected && said !== expected) {
      console.warn(`[jarvis] /tts answered in ${said}, not ${expected}: not played`)
      return { ok: false, retry: false, outage: true }
    }
    const url = URL.createObjectURL(await res.blob())
    if (said === 'yandex' || said === 'piper') {
      // Played lines forget theirs; a cancelled one never does, so keep it bounded.
      if (engineOfUrl.size > 32) engineOfUrl.clear()
      engineOfUrl.set(url, said)
    }
    return { ok: true, url }
  } catch {
    // The network, the bridge being restarted, or this attempt's own deadline.
    return { ok: false, retry: true, outage: true }
  }
}
