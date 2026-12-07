import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import { panelFrameBase, panelFrameUrl } from '../lib/panelRegistry'
import { YUG_URL } from '../config'
import { EMBED_VERSION } from './embed'
import { panelMessage } from './panelMessages'

/**
 * The control panel over his core.
 *
 * The panel (Юг-Трансфер) is shown in a frame of the same site, laid over the
 * whole screen, instead of the tab going there: the page, its microphone, the
 * voice loop and the conversation stay exactly as they were — opening and
 * closing it is a change of what is on screen, nothing else. The frame is made
 * on the first open and then kept (hidden while closed), so the panel keeps
 * its section, its scroll and its sign-in, and opens again at once.
 *
 * The panel is told it is his (`?host=jarvis`): it then does not frame JARVIS
 * again in its emblem (no second microphone), shows its small close button in
 * the top-left corner, and talks to this page by postMessage, on this site's
 * origin only (the panel's src/host.ts has the other side):
 *
 *   page → panel  { source: 'jarvis-host', v: 1, type: 'go', path, tab }
 *   panel → page  { source: 'yug-panel', v: 1, type: 'ready' | 'close' | 'route', … }
 *                 (`route` also says `signedIn`: what the panel shows is the section, or its sign-in form)
 */

export const HOST_SOURCE = 'jarvis-host'

/**
 * Where the panel is, when it can be shown over the core: configured, and on
 * this same site. Null otherwise — then «открой проект» takes the tab there,
 * as it always did, and there is no button for it.
 */
export const PANEL_BASE: URL | null = typeof location === 'undefined' ? null : panelFrameBase(YUG_URL, location)

export const goMessage = (path: string, tab: string | null) => ({ source: HOST_SOURCE, v: EMBED_VERSION, type: 'go', path, tab })

export function PanelOverlay({ base }: { base: URL }) {
  const { open, made, target } = useStore((s) => s.panel)
  const frame = useRef<HTMLIFrameElement>(null)
  const ready = useRef(false)
  /** The last request the panel has (by `seq`): the first address already carries the one it was made with. */
  const sent = useRef(0)
  const firstSrc = useRef<string | null>(null)
  /**
   * What is on screen. It follows `open` a frame later on the way up: the frame
   * made by the first open is put in the page closed and opened in the next
   * frame, or there would be nothing to fade from and it would just appear.
   */
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (!open) {
      setShown(false)
      return
    }
    let second = 0
    const first = requestAnimationFrame(() => (second = requestAnimationFrame(() => setShown(true))))
    return () => {
      cancelAnimationFrame(first)
      cancelAnimationFrame(second)
    }
  }, [open])
  if (made && firstSrc.current === null) {
    firstSrc.current = panelFrameUrl(base, target?.path ?? '/', target?.tab ?? null)
    sent.current = target?.seq ?? 0
  }

  // What the panel says: it is up (and gets what was asked meanwhile), where it is, or its close button.
  useEffect(() => {
    if (!made) return
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || e.origin !== location.origin) return
      const m = panelMessage(e.data)
      if (!m) return
      const s = useStore.getState()
      if (m.type === 'close') s.closePanel()
      else if (m.type === 'route') s.setPanelAt({ path: m.path, tab: m.tab }, m.signedIn)
      else {
        ready.current = true
        s.setPanelReady()
        const t = s.panel.target
        if (t && t.seq > sent.current) {
          sent.current = t.seq
          frame.current?.contentWindow?.postMessage(goMessage(t.path, t.tab), location.origin)
        }
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [made])

  // A section asked for while the panel is up (or kept hidden): sent now, or when it says it is ready.
  useEffect(() => {
    if (!target || target.seq <= sent.current || !ready.current) return
    sent.current = target.seq
    frame.current?.contentWindow?.postMessage(goMessage(target.path, target.tab), location.origin)
  }, [target])

  // Up: the keyboard is the panel's. Down: it comes back to his page, so Space talks again.
  useEffect(() => {
    if (!made) return
    if (shown) frame.current?.focus()
    else if (document.activeElement === frame.current) frame.current?.blur()
  }, [shown, made])

  if (!made || !firstSrc.current) return null
  return (
    <div className="panel-overlay" data-open={shown ? '1' : '0'} aria-hidden={!open}>
      <iframe
        ref={frame}
        className="panel-overlay__frame"
        src={firstSrc.current}
        title="Панель управления Юг-Трансфер"
        // The panel knows it is his by this name too: it stays through every move and reload in the frame.
        name="jarvis-panel"
        // Hidden, it takes no keys and no tab stops.
        tabIndex={open ? 0 : -1}
      />
    </div>
  )
}

/** The small button in the top-right corner of his screen that puts the panel up. */
export function PanelOpenButton({ ru }: { ru: boolean }) {
  const open = useStore((s) => s.panel.open)
  const label = ru ? 'Открыть панель управления' : 'Open the control panel'
  return (
    <button
      type="button"
      className="panel-open"
      aria-label={label}
      title={label}
      aria-expanded={open}
      onClick={() => useStore.getState().openPanel()}
    >
      <svg viewBox="0 0 16 16" aria-hidden>
        <rect x="2" y="2" width="5" height="5" rx="0.6" />
        <rect x="9" y="2" width="5" height="5" rx="0.6" />
        <rect x="2" y="9" width="5" height="5" rx="0.6" />
        <rect x="9" y="9" width="5" height="5" rx="0.6" />
      </svg>
    </button>
  )
}
