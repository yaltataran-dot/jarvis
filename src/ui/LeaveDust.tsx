import { useEffect, useRef } from 'react'
import { LEAVE_MS } from '../lib/projectOpen'

/**
 * «Открой проект Юг-Трансфер», seen: the core at the centre of the screen
 * comes apart into particles that drift out while the screen goes to the
 * platform's page colour; the tab is sent there as they are still in the air
 * (projectOpen.ts). On the other side the panel gathers particles from the
 * same place into its emblem, where he goes on running (`/?embed=core`).
 *
 * Where they were is left for it in sessionStorage — same site, same tab — as
 * `jarvis:handoff`: the core's centre and radius as fractions of the window,
 * how far out the particles had got, and when. The panel takes it once.
 *
 * With less motion asked for there are no particles: the plate fades as before.
 */

export const HANDOFF_KEY = 'jarvis:handoff'

/** How far out, in core radii, the particles have drifted when the tab goes. */
const SPREAD = 2.2

/** The reactor's ring on screen, as a fraction of the window's shorter side (scene/Core.tsx at rest). */
const RING = 0.3

/** The platform's page colour (its index.html), what the screen ends on. */
const PAGE = [17, 19, 22] as const

type Dust = { x: number; y: number; dx: number; dy: number; size: number; colour: string; swirl: number }

/** The reactor's own colours (scene/Core.tsx: the brand orange and its warm white highlight): it is the core that comes apart, and the same core the panel gathers them into. */
const COLOURS = ['#ff7a00', '#ff9a3c', '#ffb35c', '#ffd9a8', '#fff0dc']

function scatter(cx: number, cy: number, r: number, count: number): Dust[] {
  return Array.from({ length: count }, (_, i) => {
    const a = Math.random() * Math.PI * 2
    // Most of them from the ring, the rest from the core inside it.
    const on = i % 5 === 0 ? Math.random() * 0.6 : 0.9 + Math.random() * 0.14
    const out = (SPREAD - on) * (0.55 + Math.random() * 0.45)
    return {
      x: cx + Math.cos(a) * r * on,
      y: cy + Math.sin(a) * r * on,
      dx: Math.cos(a) * r * out,
      dy: Math.sin(a) * r * out,
      size: 1.2 + Math.random() * 2.2,
      colour: COLOURS[i % COLOURS.length],
      swirl: (Math.random() - 0.5) * 0.9,
    }
  })
}

export function LeaveDust() {
  const canvas = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const el = canvas.current
    const cx = el?.getContext('2d')
    if (!el || !cx || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const w = window.innerWidth
    const h = window.innerHeight
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    el.width = Math.round(w * dpr)
    el.height = Math.round(h * dpr)
    cx.scale(dpr, dpr)

    // The reactor as it stands on screen: centred on the core, as wide as its ring.
    const box = document.querySelector('.core-state')?.getBoundingClientRect()
    const x = box && box.width ? box.left + box.width / 2 : w / 2
    const y = box && box.height ? box.top + box.height / 2 : h / 2
    const r = Math.max(box?.width ? box.width / 2 : 0, Math.min(w, h) * RING)
    try {
      sessionStorage.setItem(HANDOFF_KEY, JSON.stringify({ at: Date.now(), x: x / w, y: y / h, r: r / Math.min(w, h), spread: SPREAD }))
    } catch {
      /* no storage: the panel simply shows its emblem */
    }
    document.documentElement.dataset.leaving = ''

    const dust = scatter(x, y, r, Math.round(Math.min(1800, Math.max(700, (w * h) / 1200))))
    const start = performance.now()
    let raf = 0
    const frame = (now: number) => {
      const t = Math.min(1, (now - start) / LEAVE_MS)
      const ease = 1 - Math.pow(1 - t, 3)
      cx.clearRect(0, 0, w, h)
      cx.fillStyle = `rgba(${PAGE[0]}, ${PAGE[1]}, ${PAGE[2]}, ${Math.min(1, t * 1.25)})`
      cx.fillRect(0, 0, w, h)
      cx.globalAlpha = 1 - 0.6 * t
      for (const d of dust) {
        const a = d.swirl * ease
        const px = d.x + d.dx * ease * Math.cos(a) - d.dy * ease * Math.sin(a)
        const py = d.y + d.dx * ease * Math.sin(a) + d.dy * ease * Math.cos(a)
        cx.fillStyle = d.colour
        cx.fillRect(px, py, d.size, d.size)
      }
      cx.globalAlpha = 1
      // Held on the last frame until the tab has gone.
      if (t < 1) raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)
    return () => {
      cancelAnimationFrame(raf)
      delete document.documentElement.dataset.leaving
    }
  }, [])

  return <canvas ref={canvas} className="project-leave__dust" aria-hidden />
}
