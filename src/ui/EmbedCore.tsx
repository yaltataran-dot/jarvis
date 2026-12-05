import { Component, useEffect, type CSSProperties, type ReactNode } from 'react'
import { useStore, accentFor } from '../store'
import { LANG } from '../config'
import { Scene } from '../scene/Scene'
import { CoreState } from './CoreState'
import { coreMode } from '../lib/coreMode'
import { recordFault } from '../lib/faultLog'
import { drawnMessage, embedState, stateMessage, type EmbedState } from './embed'

/**
 * JARVIS inside the panel's emblem (embed.ts): his own reactor — the same
 * Scene, Core shader and dust as on his working screen, every layer and every
 * state, the voice columns from the real analysers — only drawn small and on a
 * transparent frame (Scene's `compact`). Nothing here is a second picture of
 * it. The words are the panel's to show, from the state this posts to it.
 *
 * The panel is told when the reactor is on screen, so the particles it
 * gathered from his page hand over to it then, and told if the 3D scene stops,
 * so it shows its own picture again instead of an empty emblem.
 */

const ru = LANG === 'ru'

/** Both messages go only to the page's own origin: they are for the panel on the same site. */
const tell = (drawn: boolean) => window.parent.postMessage(drawnMessage(drawn), location.origin)

/**
 * A failed 3D scene costs the emblem its picture and nothing else: the voice
 * loop goes on, and the panel is told so it can show its own. No fallback
 * screen here — in a frame this small it would be unreadable.
 */
class SceneGuard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: unknown, info: { componentStack?: string | null }) {
    recordFault('scene', error, info.componentStack ?? '')
    tell(false)
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

/**
 * The layer the reactor has on his working screen over the 3D scene: the logo
 * at its heart, ringed by the state indicator that turns, spins up, segments
 * or sends out waves with what he is doing and swells with the voice. The very
 * component the HUD uses, sized to the small ring; waiting (not yet powered
 * on) it shows as idle, as the reactor does.
 */
function State() {
  const phase = useStore((s) => s.phase)
  const error = useStore((s) => s.error)
  const errorKind = useStore((s) => s.errorKind)
  const voiceHealth = useStore((s) => s.voiceHealth)
  const level = useStore((s) => s.level)
  const ui = useStore((s) => s.ui)
  const mode = coreMode(phase, error, errorKind, voiceHealth) ?? 'idle'
  return (
    <div className="embed-state" style={{ ['--accent' as string]: accentFor(phase === 'offline' ? 'dormant' : phase, ui) } as CSSProperties}>
      <CoreState mode={mode} level={level} compact />
    </div>
  )
}

export function EmbedCore() {
  // What the panel is told: the state, each time it changes.
  useEffect(() => {
    let last = ''
    const post = () => {
      const s = useStore.getState()
      const state: EmbedState = embedState({
        phase: s.phase,
        error: s.error,
        errorKind: s.errorKind,
        voiceHealth: s.voiceHealth,
        link: s.link,
        linkNote: s.linkNote,
        micElsewhere: s.micElsewhere,
        ru,
      })
      const key = JSON.stringify(state)
      if (key === last) return
      last = key
      // The page's own origin only: these sentences are for the panel on the same site.
      window.parent.postMessage(stateMessage(state), location.origin)
    }
    post()
    return useStore.subscribe(post)
  }, [])

  return (
    <SceneGuard>
      <Scene compact onDrawn={() => tell(true)} />
      <State />
    </SceneGuard>
  )
}
