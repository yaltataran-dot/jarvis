import type { Phase } from '../store'

/** What the core at the centre of the HUD shows (ui/Hud.tsx). */
export type CoreMode = 'idle' | 'waking' | 'listening' | 'processing' | 'speaking' | 'recovering' | 'unavailable' | 'error'

/** What the core says it is doing, under the logo and in the panel's emblem. */
export const CORE_LABEL: Record<'ru' | 'en', Record<CoreMode, string>> = {
  ru: {
    idle: 'Ожидание',
    waking: 'Активация',
    listening: 'Слушаю',
    processing: 'Обработка',
    speaking: 'Ответ',
    recovering: 'Восстановление',
    unavailable: 'Модель не подключена',
    error: 'Ошибка',
  },
  en: {
    idle: 'Standby',
    waking: 'Online',
    listening: 'Listening',
    processing: 'Processing',
    speaking: 'Responding',
    recovering: 'Recovering',
    unavailable: 'No model connected',
    error: 'Error',
  },
}

/** The realtime recogniser's state, as the store keeps it. */
export type VoiceHealthState = 'ok' | 'recovering' | 'down'

/** Phases in which the user is expected to talk: there, a recogniser that is not hearing outranks the phase. */
const HEARING: Phase[] = ['dormant', 'waking', 'listening']

/**
 * The core's state from the phase and any error on screen.
 *
 * Kept apart from the voice and from the outside world: a failure of his own
 * — the microphone, a failed start — outranks the phase and is the thing to
 * read. Trouble outside him (the usage limit, the network, the bridge
 * reconnecting) is shown as its message only: the core goes on as it was,
 * since he is still listening and still answers what needs no model.
 */
export function coreMode(
  phase: Phase,
  error: string | null,
  errorKind: 'fault' | 'service' = 'fault',
  health: VoiceHealthState = 'ok',
): CoreMode | null {
  // The start-up has its own screen; nothing of this belongs under it.
  if (phase === 'offline' || phase === 'boot') return null
  if (error && errorKind === 'fault') return 'error'
  // Waiting for his name with nothing listening is not waiting: say so.
  if (HEARING.includes(phase) && health === 'down') return 'error'
  if (HEARING.includes(phase) && health === 'recovering') return 'recovering'
  switch (phase) {
    case 'dormant':
      return 'idle'
    case 'waking':
      return 'waking'
    case 'listening':
      return 'listening'
    case 'thinking':
    case 'tooling':
      return 'processing'
    case 'speaking':
      return 'speaking'
  }
  return null
}

/**
 * The status line for a phase in which the user is expected to talk, when the
 * recogniser is not hearing; null when the phase's own text stands.
 */
/**
 * The core when no model can answer. He hears, but waiting must not look like being ready, and the moment on the way to a
 * refusal must not look like work. His own faults and a recogniser that is down stay what they are.
 */
export function coreWithModel(mode: CoreMode | null, phase: Phase, modelDown: boolean): CoreMode | null {
  if (!modelDown) return mode
  if (mode === 'idle' || mode === 'waking' || mode === 'listening') return 'unavailable'
  return mode === 'processing' && phase === 'thinking' ? 'unavailable' : mode
}

/** The status line while no model can answer and nothing else is going on. */
export function modelDownStatus(phase: Phase, modelDown: boolean, health: VoiceHealthState, ru: boolean): string | null {
  if (!modelDown || !(HEARING.includes(phase) || phase === 'thinking')) return null
  // A recogniser that is not hearing says so first: it is the thing he can act on.
  if (HEARING.includes(phase) && health !== 'ok') return null
  return ru ? 'МОДЕЛЬ НЕ ПОДКЛЮЧЕНА' : 'NO MODEL CONNECTED'
}

export function hearingStatus(phase: Phase, health: VoiceHealthState, ru: boolean): string | null {
  if (!HEARING.includes(phase) || health === 'ok') return null
  if (health === 'recovering') return ru ? 'ВОССТАНОВЛЕНИЕ РАСПОЗНАВАНИЯ…' : 'RECOVERING SPEECH RECOGNITION…'
  return ru ? 'РАСПОЗНАВАНИЕ ОСТАНОВЛЕНО — КОСНИТЕСЬ ЭКРАНА' : 'RECOGNITION STOPPED — TAP THE SCREEN'
}
