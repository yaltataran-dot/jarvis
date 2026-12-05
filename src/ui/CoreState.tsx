import { LANG } from '../config'
import { CORE_LABEL, type CoreMode } from '../lib/coreMode'

const coreLabel = CORE_LABEL[LANG === 'ru' ? 'ru' : 'en']

/**
 * The company logo at the centre of the reactor, ringed by an indicator that
 * moves differently in each state and swells with the voice — the user's while
 * listening, his while answering (`level` already follows whichever is live).
 * Pure CSS motion, keyed by data-mode; only --level changes per frame.
 *
 * The working screen's HUD draws it over the 3D scene, and so does the panel's
 * emblem (ui/EmbedCore, `compact`): the same layer, sized to the small ring,
 * without its label — the words under the emblem are the panel's.
 */
export function CoreState({ mode, level, compact = false }: { mode: CoreMode; level: number; compact?: boolean }) {
  return (
    <div
      className={compact ? 'core-state core-state--compact' : 'core-state'}
      data-mode={mode}
      style={{ ['--level' as string]: level.toFixed(3) }}
      role={compact ? undefined : 'status'}
      aria-live={compact ? undefined : 'polite'}
    >
      <div className="cs-glow" />
      <svg className="cs-rings" viewBox="-100 -100 200 200" aria-hidden>
        <circle r="96" className="cs-ring" />
        <circle r="96" className="cs-arc" />
        <circle r="88" className="cs-dash" />
      </svg>
      <img className="cs-logo" src="/ug-transfer-logo.png" alt="" draggable={false} />
      {!compact && <div className="cs-label">{coreLabel[mode]}</div>}
    </div>
  )
}
