/**
 * What the control panel has, as the panel itself says.
 *
 * The panel (Юг-Трансфер, at the configuration's YUG_URL) publishes its
 * registry next to its interface as `registry.json`: the project, every
 * section with its address, and the tabs inside a section. It is built from
 * the same list its own menu is (the panel's src/sections.ts), so a section
 * added there is one JARVIS can open by voice — nothing is written for it
 * here, in intents.ts or anywhere else.
 *
 * Read once and kept; read again when a command needs it and the last read
 * failed. Treated as data: anything that is not the expected shape is
 * dropped, and a path is only ever sent back to the panel, which checks it
 * against its own list again.
 */

export type PanelTab = { id: string; title: string; aliases: string[] }
export type PanelSection = { path: string; title: string; short: string | null; menu: boolean; aliases: string[]; tabs: PanelTab[] }
export type PanelRegistry = { project: { id: string; title: string; kind: string; aliases: string[] }; sections: PanelSection[] }

const PATH = /^\/[a-z0-9/-]{0,64}$/
const ID = /^[a-z0-9-]{1,32}$/
const text = (v: unknown, max = 60): string | null => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null)
const names = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => text(x)).filter((x): x is string => Boolean(x)).slice(0, 12) : [])

/** The registry from what the panel served, or null when it is not one. */
export function parseRegistry(raw: unknown): PanelRegistry | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const p = r.project as Record<string, unknown> | undefined
  if (r.v !== 1 || !p || !Array.isArray(r.sections)) return null
  const title = text(p.title)
  if (!title || typeof p.id !== 'string' || !ID.test(p.id)) return null
  const sections: PanelSection[] = []
  for (const s of (r.sections as unknown[]).slice(0, 40)) {
    if (!s || typeof s !== 'object') continue
    const e = s as Record<string, unknown>
    const t = text(e.title)
    if (!t || typeof e.path !== 'string' || !PATH.test(e.path) || sections.some((x) => x.path === e.path)) continue
    const tabs: PanelTab[] = []
    for (const tab of Array.isArray(e.tabs) ? (e.tabs as unknown[]).slice(0, 20) : []) {
      const o = tab as Record<string, unknown> | null
      const tt = text(o?.title)
      if (tt && typeof o?.id === 'string' && ID.test(o.id)) tabs.push({ id: o.id, title: tt, aliases: names(o.aliases) })
    }
    sections.push({ path: e.path, title: t, short: text(e.short)?.replace(/\.$/, '') ?? null, menu: e.menu !== false, aliases: names(e.aliases), tabs })
  }
  return { project: { id: p.id, title, kind: text(p.kind) ?? 'Панель управления', aliases: names(p.aliases) }, sections }
}

/**
 * The panel's address inside this page, or null when it cannot be shown here:
 * not configured, not http(s), or on another site — a frame of another site
 * would be refused by the panel (it lets only its own site frame it), and
 * this page would have to go there instead.
 */
export function panelFrameBase(raw: string | undefined, here: { href: string; origin: string }): URL | null {
  if (!raw) return null
  try {
    const url = /^\/(?!\/)/.test(raw) ? new URL(raw, here.href) : new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.origin !== here.origin) return null
    if (!url.pathname.endsWith('/')) url.pathname += '/'
    url.search = ''
    url.hash = ''
    return url
  } catch {
    return null
  }
}

/** The address the frame first opens: the panel, a section of it and a tab, marked as shown by JARVIS. */
export function panelFrameUrl(base: URL, path = '/', tab: string | null = null): string {
  const url = new URL(path.replace(/^\/+/, ''), base)
  url.searchParams.set('host', 'jarvis')
  if (tab) url.searchParams.set('tab', tab)
  return url.href
}

/** Reads the registry; one read at a time, kept once it succeeds. */
export function createRegistryLoader(base: URL | null, get: (url: string) => Promise<unknown> = defaultGet) {
  let kept: PanelRegistry | null = null
  let pending: Promise<PanelRegistry | null> | null = null
  const load = (): Promise<PanelRegistry | null> => {
    if (kept || !base) return Promise.resolve(kept)
    pending ??= get(new URL('registry.json', base).href)
      .then((raw) => (kept = parseRegistry(raw)))
      .catch(() => null)
      .finally(() => (pending = null))
    return pending
  }
  return { load, current: () => kept }
}

async function defaultGet(url: string): Promise<unknown> {
  const r = await fetch(url, { cache: 'no-cache', credentials: 'same-origin' })
  if (!r.ok) throw new Error(`registry ${r.status}`)
  return r.json()
}

/** The sections said in one sentence, in the menu's order: for «какие разделы есть в панели». */
export function describeSections(reg: PanelRegistry): string {
  const menu = reg.sections.filter((s) => s.menu).map((s) => s.title)
  return menu.length ? `В панели управления ${reg.project.title}: ${menu.join(', ')}.` : `Разделы панели ${reg.project.title} сейчас неизвестны.`
}
