import { PANEL_SOURCE, EMBED_VERSION } from './embed'

/** What the panel in the frame says to the page (PanelOverlay.tsx; the panel's src/host.ts has the other side). */
export type FromPanel = { type: 'ready' } | { type: 'close' } | { type: 'route'; path: string; tab: string | null; signedIn: boolean | null }

/** The panel's message, or null for anything else. */
export function panelMessage(data: unknown): FromPanel | null {
  if (!data || typeof data !== 'object') return null
  const m = data as Record<string, unknown>
  if (m.source !== PANEL_SOURCE || m.v !== EMBED_VERSION) return null
  if (m.type === 'ready' || m.type === 'close') return { type: m.type }
  if (m.type === 'route' && typeof m.path === 'string' && m.path.length <= 80)
    return {
      type: 'route',
      path: m.path,
      tab: typeof m.tab === 'string' && m.tab.length <= 40 ? m.tab : null,
      // Whether the panel is signed in: a section shown behind its sign-in form is not a section opened.
      signedIn: typeof m.signedIn === 'boolean' ? m.signedIn : null,
    }
  return null
}

