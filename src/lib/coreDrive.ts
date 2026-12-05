/**
 * What the reactor's layers (scene/Core.tsx) should be doing in each phase.
 *
 *   idle        everything turning slowly; motes drifting out; no pulse
 *   listening   brighter; motes drawn in towards the centre; the outer ring
 *               breathes with the microphone
 *   thinking    the inner layers speed up; a pulse of light runs round the
 *               ring; motes turn with it rather than in or out
 *   speaking    motes carried outwards; pulses round the ring as strong as
 *               his voice; the wave round the logo is his voice
 *
 * The phase is the store's (the one source of truth). Each layer has its own
 * rate, so the layers move together but never in step. The shown drive
 * follows the target over a few tenths of a second, so a change of phase is a
 * change of pace, never a jump.
 */
export type CoreDrive = {
  /** 0..1 — how much of each state is showing; they cross-fade. */
  listen: number
  think: number
  speak: number
  /** Brightness of the whole ring; 1 is the authored look. */
  glow: number
  /** Rates of the layers' own clocks: the lit segments, the comets on the
   *  thin orbits, the pulse round the ring, the motes. */
  segments: number
  comets: number
  pulse: number
  motes: number
  /** Which way the motes travel: -1 in to the centre, 1 out, 0 round. */
  flow: number
}

const IDLE: CoreDrive = { listen: 0, think: 0, speak: 0, glow: 1, segments: 0.35, comets: 0.5, pulse: 0, motes: 0.25, flow: 0.4 }

const TARGETS: Record<string, CoreDrive> = {
  // Under the start-up screen: barely turning, a little dimmer.
  offline: { ...IDLE, glow: 0.85, segments: 0.1, comets: 0.15, motes: 0.1 },
  boot: { ...IDLE, glow: 0.9 },
  dormant: IDLE,
  waking: { listen: 1, think: 0, speak: 0, glow: 1.14, segments: 0.9, comets: 1.2, pulse: 0, motes: 0.7, flow: -1 },
  listening: { listen: 1, think: 0, speak: 0, glow: 1.12, segments: 0.6, comets: 0.9, pulse: 0, motes: 0.7, flow: -1 },
  thinking: { listen: 0, think: 1, speak: 0, glow: 1.05, segments: 1.6, comets: 2.2, pulse: 1, motes: 0.9, flow: 0 },
  tooling: { listen: 0, think: 1, speak: 0, glow: 1.08, segments: 2, comets: 2.6, pulse: 1.25, motes: 1, flow: 0 },
  speaking: { listen: 0, think: 0, speak: 1, glow: 1.08, segments: 0.8, comets: 1.1, pulse: 0.7, motes: 0.85, flow: 1 },
}

export function coreTarget(phase: string): CoreDrive {
  return TARGETS[phase] ?? IDLE
}

export function idleDrive(): CoreDrive {
  return { ...IDLE }
}

/** How fast the shown drive closes on the target, per second. */
export const EASE = 3.2

/** One step of `shown` towards `target`, in place. */
export function followCore(shown: CoreDrive, target: CoreDrive, dt: number): CoreDrive {
  const k = Math.min(1, Math.max(0, dt) * EASE)
  for (const key of Object.keys(shown) as (keyof CoreDrive)[]) shown[key] += (target[key] - shown[key]) * k
  return shown
}

/**
 * Effect quality from the frame time: 1 full, down to 0.35 on a machine that
 * cannot keep up. `avgMs` is a smoothed frame time. It steps down quickly
 * when frames run long, and back up only when they have been short for a
 * while, so it does not flap at the edge.
 */
export function nextQuality(quality: number, avgMs: number, dt: number): number {
  if (avgMs > 26) return Math.max(0.35, quality - dt * 0.5)
  if (avgMs < 19) return Math.min(1, quality + dt * 0.1)
  return quality
}
