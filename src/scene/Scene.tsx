import { useEffect, useMemo, useRef, useState } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import {
  EffectComposer,
  Bloom,
  ChromaticAberration,
  Vignette,
  Noise,
} from '@react-three/postprocessing'
import { BlendFunction } from 'postprocessing'
import * as THREE from 'three'
import { ContextGuard } from './ContextGuard'
import { Core } from './Core'
import { Particles } from './Particles'
import { Orbits } from './Orbits'
import { scenePace, TIERS } from '../lib/renderPace'
import { useStore, phaseColor, accentFor, type Phase } from '../store'
import { coreTarget, followCore, idleDrive, nextQuality, type CoreDrive } from '../lib/coreDrive'

/** Rings spin harder while JARVIS is working — reads as effort. */
const spinFor: Record<Phase, number> = {
  offline: 0.08, // barely turning — the machine is off
  boot: 3.2,
  dormant: 0.25,
  waking: 4.5,
  listening: 1.1,
  thinking: 2.8,
  tooling: 3.6,
  speaking: 1.4,
}

/**
 * Surface displacement amplitude. Both states where nothing is happening get
 * the calm figure: 'offline' is the quietest moment in the whole piece — the
 * reactor hasn't been powered on yet — so it must not be the most agitated
 * thing on screen.
 */
/*
 * Much lower than they were. At 0.13/0.26 on a unit sphere the displacement is
 * a quarter of the radius, which is not a reactor breathing — it is a potato.
 * The reference core is a clean circle whose surface only shimmers; the drama
 * belongs to the instrument rings around it, not to the silhouette.
 */
const AMP_CALM = 0.035
const AMP_LIVE = 0.085

/**
 * Everything the three children animate from, in one mutable object.
 *
 * These used to be render-time props, which had two consequences. The scene
 * subscribed to mic level, so the entire r3f tree reconciled sixty times a
 * second for numbers that never leave useFrame; and because they were only
 * delivered on a re-render, they were delivered late or — before the analyser
 * starts and `level` is a constant zero — not at all, which is why the ignition
 * screen never picked up its own spin rate.
 *
 * Nothing here belongs in React state. The scene is updated by mutation and
 * React only ever mounts it: Rig writes this object once per frame, the
 * children read it in their own useFrame. Children subscribe to the frame loop
 * before their parent does, so they are reading the previous frame's values —
 * one frame of lag on quantities that are all lerped anyway, and invisible.
 */
export type Drive = {
  color: THREE.Color
  /** 0..1 smoothed loudness, with an idle breath under it. */
  level: number
  /** Rotation multiplier for the drifting dust. */
  spin: number
  /** Target displacement amplitude for the core surface. */
  amp: number
  /** 0..1 power-up reveal — the ring assembles outwards from the centre. */
  open: number
  /**
   * The reactor slice of the ui state, already resolved and smoothed.
   *
   * Everything here is a no-op at UI_DEFAULTS: colour follows the phase exactly
   * as it always did, and the three multipliers sit at one.
   */
  reactor: {
    /** ui.reactor.color if set, otherwise the accent. */
    color: THREE.Color
    scale: number
    intensity: number
    /** Multiplier on the ring's own rotation rate. */
    spin: number
    /** 0 ring, 1 sphere, 2 wire — a number because it ends up in a uniform. */
    style: number
    visible: boolean
  }
  /** The layers' state, eased between phases (lib/coreDrive). */
  core: CoreDrive
  /**
   * Each layer's own clock, accumulated from its rate — so a layer speeds up
   * from where it is instead of jumping to where a faster clock would be.
   */
  clocks: { segments: number; comets: number; pulse: number; motes: number }
  /** 1 full effects, down to 0.35 on a machine that cannot keep up. */
  quality: number
  /** The system asks for reduced motion: the layers turn, slowly, and nothing flies. */
  still: boolean
  /**
   * The ring's diameter as a share of the frame's shorter side: the working
   * screen's 0.6, or nearly the whole frame for the panel's emblem
   * (`compact`), where the same reactor is drawn small.
   */
  fit: number
  /** Point sizes are in pixels: a small frame takes smaller points, so the dust keeps its look. */
  pointScale: number
}

/** The ring's share of the frame on the working screen, and in the panel's emblem. */
export const FIT_FULL = 0.6
/** Small enough that the outer halo (out to about 1.37 ring radii) is inside the frame, not cut by it. */
export const FIT_COMPACT = 0.7

/**
 * A colour target that only re-parses when the string actually changes.
 *
 * The colours in the ui slice are arbitrary CSS written by JARVIS, and
 * THREE.Color.set logs a warning for anything it cannot parse. Setting one
 * unconditionally per frame turns a single typo into sixty console lines a
 * second, which drowns everything else out during a demo.
 */
type Tint = { key: string; color: THREE.Color }

function aim(tint: Tint, css: string): THREE.Color {
  if (tint.key !== css) {
    tint.key = css
    tint.color.set(css)
  }
  return tint.color
}

const STYLE_INDEX = { ring: 0, sphere: 1, wire: 2 } as const

function Rig({ compact, onDrawn }: { compact: boolean; onDrawn?: () => void }) {
  const drive = useMemo<Drive>(
    () => ({
      color: new THREE.Color(phaseColor.offline),
      level: 0,
      spin: spinFor.offline,
      amp: AMP_CALM,
      open: 0,
      reactor: {
        color: new THREE.Color(phaseColor.offline),
        scale: 1,
        intensity: 1,
        spin: 1,
        style: STYLE_INDEX.ring,
        visible: true,
      },
      core: idleDrive(),
      clocks: { segments: 0, comets: 0, pulse: 0, motes: 0 },
      quality: 1,
      still: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
      fit: compact ? FIT_COMPACT : FIT_FULL,
      pointScale: 1,
    }),
    [compact],
  )
  /** Frames drawn, until the first few are on screen and the panel is told (onDrawn). */
  const drawn = useRef(0)
  /** Smoothed frame time, for the quality step-down. */
  const frameMs = useRef(16.7)
  const target = useMemo<Tint>(() => ({ key: '', color: new THREE.Color() }), [])
  const reactorTarget = useMemo<Tint>(
    () => ({ key: '', color: new THREE.Color() }),
    [],
  )

  useFrame((state, dt) => {
    // Read imperatively rather than subscribing — see the note on Drive.
    const { phase: now, level, ui } = useStore.getState()
    // In the panel's emblem the reactor has just been handed the particles of the one
    // that left JARVIS's screen: until he is powered on it waits lit and calm, as when
    // dormant, instead of going dark ("the machine is off") under the words «Запуск».
    const phase: Phase = compact && now === 'offline' ? 'dormant' : now

    // accentFor owns the accent -> palette -> phase resolution order. The scene
    // asking the store for the answer rather than working it out again is what
    // keeps the orb and the HUD from ever disagreeing about the colour.
    const accent = accentFor(phase, ui)
    drive.color.lerp(aim(target, accent), Math.min(1, dt * 2.5))

    const r = ui.reactor
    drive.reactor.color.lerp(
      aim(reactorTarget, r.color ?? accent),
      Math.min(1, dt * 2.5),
    )
    // Smoothed rather than assigned, so "make it twice the size" grows into
    // place instead of snapping. The style is the exception: it is a mode, and
    // easing between two of them would drag the picture through the third.
    const k = Math.min(1, dt * 5)
    drive.reactor.scale += (r.scale - drive.reactor.scale) * k
    drive.reactor.intensity += (r.intensity - drive.reactor.intensity) * k
    drive.reactor.spin += (r.spin - drive.reactor.spin) * k
    drive.reactor.style = STYLE_INDEX[r.style] ?? STYLE_INDEX.ring
    drive.reactor.visible = r.visible

    drive.spin += (spinFor[phase] - drive.spin) * Math.min(1, dt * 2)
    drive.amp = phase === 'dormant' || phase === 'offline' ? AMP_CALM : AMP_LIVE
    // Held shut until the reactor is powered on, so the ring builds itself out
    // of the centre on the ignition click rather than simply appearing.
    drive.open = phase === 'offline' ? 0.28 : phase === 'boot' ? 0.7 : 1.6

    // Idle breathing so the orb is never completely still.
    const idle = phase === 'offline' ? 0.02 : phase === 'dormant' ? 0.05 : 0.12
    const breathe =
      (Math.sin(state.clock.elapsedTime * 0.9) * 0.5 + 0.5) * idle
    const want = Math.max(level, breathe)
    drive.level += (want - drive.level) * Math.min(1, dt * 9)

    // The layers: eased towards the phase's pace, each on its own clock.
    // Reduced motion keeps them turning at a fifth of the pace.
    const c = followCore(drive.core, coreTarget(phase), dt)
    const pace = drive.still ? 0.2 : 1
    drive.clocks.segments += dt * c.segments * pace
    drive.clocks.comets += dt * c.comets * pace
    drive.clocks.pulse += dt * c.pulse * pace
    drive.clocks.motes += dt * c.motes * pace
    // A hidden tab hands back one long frame; that is not a slow machine.
    // In the full scene the frame's own cost: its rate is held down on purpose (Pace), and a slow machine's frames are
    // long ones too, which this filter threw away, so the step-down never came where it was needed most.
    if (!compact) frameMs.current = scenePace.costMs || frameMs.current
    else if (dt < 0.25) frameMs.current += (dt * 1000 - frameMs.current) * Math.min(1, dt * 2)
    drive.quality = nextQuality(drive.quality, frameMs.current, dt)
    // Tuned for a full window (about 900 px tall); a small frame scales them down.
    drive.pointScale = Math.min(1, Math.max(0.3, state.size.height / 900))
    // A few frames in, the ring has opened enough to be seen: say so, once.
    if (onDrawn && drawn.current < 3 && ++drawn.current === 3) onDrawn()

    // Slow drift on the camera keeps handheld-ish life in the shot.
    const t = state.clock.elapsedTime
    state.camera.position.x = Math.sin(t * 0.13) * 0.35
    state.camera.position.y = Math.cos(t * 0.17) * 0.22
    state.camera.lookAt(0, 0, 0)
  })

  // Nothing in here is lit: both the core and the dust are raw ShaderMaterials,
  // which do not read the light list. The scene therefore has no lights at all.
  //
  // The tilted gyro rings that used to sit here are gone. Steeply tilted arcs
  // crossing in front of a complete circle do not read as depth — they read as
  // scratches on the lens, and as broken circles in a design whose whole
  // subject is one unbroken one.
  return (
    <>
      <Core drive={drive} />
      <Particles drive={drive} />
      <Orbits />
    </>
  )
}

/**
 * The full scene's pace (renderPace.ts): draws on demand, so a frame can be followed by a rest for the rest of the page,
 * and holds the DPR and the bloom's resolution to what this machine can do. Keeping up, it asks for the next frame at once:
 * the same frames as a free-running loop.
 */
function Pace({ onTier }: { onTier: (tier: number) => void }) {
  const invalidate = useThree((s) => s.invalidate)
  const started = useRef(0)
  const rested = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useFrame(() => {
    const now = performance.now()
    // From this frame's start to the next's, less the rest that was asked for. Not a hidden tab's long sleep.
    if (started.current && !document.hidden && scenePace.frame(now - started.current - rested.current, now)) onTier(scenePace.tier)
    started.current = now
  }, -1000)

  // After everything that draws (the composer's own frame is priority 1).
  useFrame(() => {
    const rest = scenePace.restMs
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    if (rest <= 0) {
      rested.current = 0
      invalidate()
      return
    }
    // What was asked for, not what passed: a timer that fires late because the thread is busy is that machine's cost.
    let asked = rest
    const next = () => {
      const held = scenePace.holdUntil - performance.now()
      if (held > 0) {
        asked += held
        timer.current = setTimeout(next, held)
        return
      }
      rested.current = asked
      invalidate()
    }
    timer.current = setTimeout(next, rest)
  }, 2)

  useEffect(() => {
    invalidate()
    // Nothing may leave the loop stopped: a context restored, a tab come back.
    const keep = setInterval(() => {
      if (performance.now() - started.current > MAX_QUIET_MS) invalidate()
    }, MAX_QUIET_MS)
    return () => {
      clearInterval(keep)
      if (timer.current) clearTimeout(timer.current)
    }
  }, [invalidate])
  return null
}

const MAX_QUIET_MS = 2000

/**
 * The reactor. `compact` is the same reactor for the Юг-Трансфер panel's
 * emblem (ui/EmbedCore): the ring fills the small frame, the frame stays
 * transparent over the panel, and only the bloom is kept of the lens effects —
 * the vignette and the grain would lay a dark square over the panel.
 * `onDrawn` is called once the first frames are on screen.
 */
export function Scene({ compact = false, onDrawn }: { compact?: boolean; onDrawn?: () => void }) {
  // By props, rarely (a step of the pace). A ref on an effect would reach JSON.stringify(props) in its wrapper and stop the
  // scene; and setDpr would be undone by the Canvas's own dpr prop on the next render.
  const [tier, setTier] = useState(0)
  if (compact) {
    return (
      <Canvas className="scene" camera={{ position: [0, 0, 6.2], fov: 45 }} gl={{ antialias: true, alpha: true, premultipliedAlpha: true }} dpr={[1, 1.5]}>
        <ContextGuard />
        <Rig compact onDrawn={onDrawn} />
        <EffectComposer multisampling={0}>
          <Bloom intensity={1.15} luminanceThreshold={0.22} luminanceSmoothing={0.85} mipmapBlur radius={0.72} />
        </EffectComposer>
      </Canvas>
    )
  }
  return (
    <Canvas
      className="scene"
      camera={{ position: [0, 0, 6.2], fov: 45 }}
      // No antialias: everything is drawn into the composer's own target, with multisampling={0} (below), and only a
      // full-screen pass reaches this canvas. There is no edge here for it to smooth, and it was paid for on every frame.
      gl={{ antialias: false, alpha: true }}
      dpr={tier === 0 ? [1, TIERS[0].dpr] : Math.min(window.devicePixelRatio || 1, TIERS[tier].dpr)}
      frameloop="demand"
    >
      <ContextGuard />
      <Pace onTier={setTier} />
      <Rig compact={false} onDrawn={onDrawn} />
      {/*
        multisampling={0} on purpose. The default is 8, which allocates a
        half-float MSAA target — at dpr 2 that is a 3200x1800 buffer — and there
        is not one polygon edge in this scene for it to smooth: everything is
        additive blobs, point sprites and lines, all of which are already
        soft-edged by their own falloff and then blurred again by bloom.

        Tone mapping is also deliberate, if less obviously so. EffectComposer
        forces gl.toneMapping to NoToneMapping while it is mounted (there is no
        prop for it), so the additive output clips instead of rolling off. That
        hard clip to white is the neon look this piece wants — the sweep and the
        rim are meant to blow out. If you ever want the filmic roll-off back,
        add a <ToneMapping mode={ToneMappingMode.ACES_FILMIC} /> effect at the
        end of this chain rather than touching the renderer.
      */}
      <EffectComposer multisampling={0}>
        {/* Bloom is what turns additive lines into "hologram". */}
        <Bloom
          resolutionScale={TIERS[tier].bloom}
          intensity={1.15}
          // A higher threshold keeps the mid-tones intact so the orb doesn't
          // flatten into a solid white disc.
          luminanceThreshold={0.22}
          luminanceSmoothing={0.85}
          mipmapBlur
          radius={0.72}
        />
        <ChromaticAberration
          offset={new THREE.Vector2(0.0009, 0.0012)}
          radialModulation={false}
          modulationOffset={0}
        />
        <Noise opacity={0.035} blendFunction={BlendFunction.OVERLAY} />
        <Vignette eskil={false} offset={0.22} darkness={0.95} />
      </EffectComposer>
    </Canvas>
  )
}
