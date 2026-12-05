import { useRef, useMemo } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import type { Drive } from './Scene'
import { BANDS, spectrum } from '../lib/voiceSpectrum'

/**
 * The reactor.
 *
 * Modelled on the JARVIS: A Second Screen Experience interface rather than on
 * the suit HUD, because that is the thing this app actually is — an assistant
 * you talk to, sitting idle and listening, not a targeting display. That
 * interface is one big COMPLETE ring: a soft teal torus with a dusty, eroded
 * outer edge and a finely textured disc inside it, on near-black. There is no
 * compass, there are no gauges, and nothing is a broken arc.
 *
 * It is drawn as a single camera-facing plane with a polar fragment shader
 * rather than as geometry. Everything here is a function of radius and angle,
 * which is exactly what a shader is good at, and it means the eroded edge is
 * real per-pixel turbulence instead of a displaced mesh pretending to be a
 * ring — which is how the old build ended up with a lumpy sphere.
 */

const vertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

const fragment = /* glsl */ `
  uniform vec3  uColor;
  uniform vec3  uHot;
  uniform float uLevel;
  uniform float uPhase;
  uniform float uOpen;
  uniform float uZoom;
  uniform float uIntensity;
  uniform float uStyle;

  // The working screen's layers (lib/coreDrive): how much of each state is
  // showing, the brightness, each layer's own clock, which way the motes run.
  uniform float uListen;
  uniform float uThink;
  uniform float uSpeak;
  uniform float uGlow;
  uniform vec4  uClocks; // segments, comets, pulse, motes
  uniform float uFlow;
  uniform float uQuality;
  // The voice round the logo: real analyser bands only (lib/voiceSpectrum),
  // all zero when there is no real signal.
  uniform float uSpec[${BANDS}];
  uniform float uEnergy;
  uniform float uWaveR;

  varying vec2 vUv;

  // -- value noise + fbm ----------------------------------------------------
  vec2 hash(vec2 p) {
    p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
    return -1.0 + 2.0 * fract(sin(p) * 43758.5453123);
  }

  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(dot(hash(i + vec2(0.0, 0.0)), f - vec2(0.0, 0.0)),
          dot(hash(i + vec2(1.0, 0.0)), f - vec2(1.0, 0.0)), u.x),
      mix(dot(hash(i + vec2(0.0, 1.0)), f - vec2(0.0, 1.0)),
          dot(hash(i + vec2(1.0, 1.0)), f - vec2(1.0, 1.0)), u.x),
      u.y);
  }

  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 5; i++) {
      v += a * noise(p);
      p *= 2.02;
      a *= 0.5;
    }
    return v;
  }

  // A soft complete circle at radius r0, w wide.
  float band(float r, float r0, float w) {
    return exp(-pow((r - r0) / w, 2.0));
  }

  #define TAU 6.28318530718
  #define PI  3.14159265359

  // Signed angular distance, wrapped to -pi..pi.
  float wrapA(float x) {
    return mod(x + PI, TAU) - PI;
  }

  float hash1(float n) {
    return fract(sin(n * 12.9898) * 43758.5453);
  }

  // A light running along the circle at radius r0: bright head at angle
  // 'head', a tail of 'len' radians behind it. dir 1 runs anticlockwise.
  float comet(float a, float r, float r0, float head, float len, float dir) {
    float d = wrapA(a - head) * dir;
    float tail = smoothstep(-len, 0.0, d) * (1.0 - smoothstep(0.0, 0.035, d));
    return tail * tail * exp(-pow((r - r0) / (0.005 + 0.005 * tail), 2.0));
  }

  // The voice band for the column at its centre angle: counted from the top,
  // mirrored left and right, so the wave is whole and has no seam.
  float specAt(float a) {
    int i = int(min(floor(abs(wrapA(a - PI * 0.5)) / PI * float(${BANDS})), float(${BANDS - 1})));
    return uSpec[i];
  }

  void main() {
    // The shader field is scaled up so the ring sits in the middle of the
    // frame with dark margin around it — the reference disc, not something that
    // fills the screen edge to edge. Angle is scale-invariant, so the erosion
    // pattern is untouched.
    vec2 p = (vUv * 2.0 - 1.0) * uZoom;
    float r = length(p);
    float a = atan(p.y, p.x);

    // Sampling the turbulence on the unit circle rather than on p keeps it
    // continuous across the -pi/pi seam, which a plain atan lookup is not.
    vec2 ring = vec2(cos(a), sin(a));

    // -- the main ring ------------------------------------------------------
    // Its radius wanders on two scales, so the outline is never a clean
    // geometric circle — this dusty, breathing edge is the whole character of
    // the thing. The slow term drifts; the fine term shivers.
    float wob   = fbm(ring * 2.6 + vec2(uPhase * 0.22, 0.0)) * 0.055;
    float grain = fbm(ring * 9.0 - vec2(uPhase * 0.4, 0.0)) * 0.020;
    // On the working screen it also breathes on its own slow clock, and while
    // he listens it swells a little with the voice (uLevel is already eased).
    float breath = sin(uClocks.x * 1.7) * 0.004 + uListen * uLevel * 0.012;
    float R = 0.74 + wob + grain + uLevel * 0.03 + breath;

    // Erosion: the outer boundary is eaten away in patches, so the ring reads
    // as something luminous and unstable rather than as a drawn stroke.
    float erode = smoothstep(-0.25, 0.35, fbm(ring * 5.0 + vec2(uPhase * 0.5, 3.0)));

    // -- style ---------------------------------------------------------------
    // Weights on the terms that already exist rather than three shaders or
    // three meshes. Every k below is exactly 1.0 and the body fill is exactly
    // 0.0 at uStyle 0, so 'ring' is the authored look untouched, term for term.
    //
    // 'sphere' fills the interior and lets the outline go soft, which is the
    // whole difference between a body and a drawn circle. 'wire' does the
    // opposite: it keeps only the things that are genuinely lines — the
    // concentric hairlines and the polar weave — and drops the washes and the
    // glow that were filling the space between them.
    float wSphere = clamp(1.0 - abs(uStyle - 1.0), 0.0, 1.0);
    float wWire   = clamp(1.0 - abs(uStyle - 2.0), 0.0, 1.0);

    float kOutline = mix(1.0, 0.45, wSphere) * mix(1.0, 0.70, wWire);
    float kDust    = mix(1.0, 0.30, wSphere) * mix(1.0, 0.80, wWire);
    float kLines   = mix(1.0, 0.35, wSphere) * mix(1.0, 3.00, wWire);
    float kMesh    = mix(1.0, 0.60, wSphere) * mix(1.0, 2.60, wWire);
    float kWash    = mix(1.0, 1.60, wSphere) * mix(1.0, 0.00, wWire);
    float kGlow    = mix(1.0, 2.20, wSphere) * mix(1.0, 0.30, wWire);

    float outer = band(r, R, 0.030) * (0.45 + erode * 0.6);
    // A second, tighter pass just inside gives the ring an inner wall, which is
    // what makes it read as a tube seen slightly from the front.
    float wall  = band(r, R - 0.055, 0.020) * 0.5;
    // A fine bright filament riding the outer edge.
    float edge  = band(r, R + 0.004, 0.007) * (0.5 + uLevel * 0.45);

    // Dust: a scatter of bright motes clinging to the outer edge, densest right
    // at the rim and thinning outward, so the ring dissolves into grains rather
    // than ending at a line. This is the single most reference-accurate detail.
    float speck = fbm(ring * 46.0 + vec2(uPhase * 0.15, 11.0));
    speck = pow(max(speck, 0.0), 3.0);
    float dust = speck * band(r, R + 0.028, 0.055) * (1.4 + uLevel);

    // -- radar sweep --------------------------------------------------------
    // A soft luminous wedge travelling around the ring, leaving a fading wake
    // behind it — the one moving element the eye locks onto. Its wake also
    // rekindles the dust it passes, so the edge glitters in its path.
    float sweepA = mod(uPhase * 0.55, TAU);
    float dA = mod(a - sweepA + TAU + 3.14159, TAU) - 3.14159; // signed, wrapped
    // Both edges eased. A hard step on the leading edge cuts the wake off with
    // a visible radial seam, which reads as a rendering fault rather than as a
    // sweep — it was the one artefact in the whole ring.
    float wake = smoothstep(-2.6, -0.15, dA) * (1.0 - smoothstep(0.0, 0.22, dA));
    float radar = wake * band(r, R - 0.02, 0.075) * (0.55 + uLevel * 0.45);

    // -- concentric hairlines inside ---------------------------------------
    float lines =
        band(r, 0.615, 0.0035) * 0.45
      + band(r, 0.560, 0.0030) * 0.28
      + band(r, 0.470, 0.0035) * 0.36;

    // -- the textured core disc --------------------------------------------
    // Two counter-rotating polar meshes, dense enough to read as a woven
    // membrane rather than as stripes. The counter-rotation keeps it alive
    // without ever resolving into a direction the eye can follow.
    float m1 = (sin(a * 96.0 + uPhase * 0.6) * 0.5 + 0.5)
             * (sin(r * 210.0) * 0.5 + 0.5);
    float m2 = (sin(a * 60.0 - uPhase * 0.4) * 0.5 + 0.5)
             * (sin(r * 150.0 - uPhase) * 0.5 + 0.5);
    float mesh = mix(m1, m2, 0.5);
    float core = smoothstep(0.40, 0.36, r);
    float coreTex = core * (0.04 * kWash + mesh * 0.12 * kMesh) * (0.55 + uLevel * 0.9);
    // The disc's own soft rim.
    float coreEdge = band(r, 0.385, 0.010) * (0.55 + uLevel * 0.5);

    // A slow pulse rippling out through the core, the reactor's heartbeat.
    float pulse = band(r, fract(uPhase * 0.08) * 0.40, 0.020) * core * 0.45;

    // -- inner glow ---------------------------------------------------------
    float bloom = exp(-r * 3.4) * (0.16 + uLevel * 0.34);

    // The one term with no counterpart in the ring: a solid interior out to the
    // wandering rim, so the sphere is lit all the way across instead of being a
    // hoop with a textured disc floating in the middle of it.
    float bodyFill = wSphere * smoothstep(R + 0.02, R - 0.32, r)
                   * (0.10 + uLevel * 0.10);

    // =======================================================================
    // The working screen's layers, after the start-up ring: each on its own
    // clock, so they move together but never in step. Weighted down in the
    // sphere and wire styles, which are about other things.
    float kLayers = mix(1.0, 0.5, wSphere) * mix(1.0, 0.6, wWire);

    // -- outer halo ----------------------------------------------------------
    // Two soft shells outside the ring, uneven round the circle and slowly
    // changing, with the odd flare of energy coming and going along the rim.
    float haloN = noise(ring * 1.9 + vec2(uPhase * 0.11, 4.0)) * 0.5 + 0.5;
    float haloR = R + 0.075 + sin(uClocks.x * 0.6) * 0.008;
    float halo = band(r, haloR, 0.065) * (0.05 + 0.13 * haloN)
               + band(r, R + 0.16, 0.11) * 0.035 * haloN;
    float flare = smoothstep(0.30, 0.62, noise(ring * 2.3 + vec2(9.0, uPhase * 0.35)));
    flare *= band(r, R + 0.02, 0.045) * 0.24;
    halo *= 1.0 + 0.5 * uListen * uLevel;

    // -- the inner ring: a segmented track with lights running over it ------
    // 72 segments; two lit runs going opposite ways at different speeds.
    float cell = fract(a / TAU * 72.0);
    float segs = smoothstep(0.0, 0.08, cell) * (1.0 - smoothstep(0.55, 0.63, cell));
    float run1 = wrapA(a - uClocks.x * 0.9);
    float run2 = -wrapA(a + uClocks.x * 0.55 + 2.0);
    float lit = smoothstep(-1.5, 0.0, run1) * (1.0 - smoothstep(0.0, 0.06, run1))
              + 0.6 * smoothstep(-0.9, 0.0, run2) * (1.0 - smoothstep(0.0, 0.06, run2));
    float segRing = band(r, 0.615, 0.011) * segs * (0.08 + lit * 0.6);

    // -- thin orbits, with comets and specks of light on them -----------------
    float comets = 0.0;
    float orbitDust = 0.0;
    if (uQuality > 0.45) {
      for (int i = 0; i < 3; i++) {
        float fi = float(i);
        comets += comet(a, r, 0.560, uClocks.y * (0.7 + fi * 0.08) + fi * 2.094, 1.1, 1.0);
      }
      for (int i = 0; i < 2; i++) {
        float fi = float(i);
        comets += 0.8 * comet(a, r, 0.470, -uClocks.y * (0.5 + fi * 0.11) + fi * 3.14, 0.8, -1.0);
      }
      // Specks carried round each orbit at its own pace.
      float th1 = uClocks.y * 0.22;
      float th2 = -uClocks.y * 0.15;
      vec2 o1 = vec2(cos(a - th1), sin(a - th1));
      vec2 o2 = vec2(cos(a - th2), sin(a - th2));
      orbitDust = pow(max(noise(o1 * 26.0), 0.0) * 2.2, 4.0) * band(r, 0.560, 0.010)
                + pow(max(noise(o2 * 21.0 + 5.0), 0.0) * 2.2, 4.0) * band(r, 0.470, 0.010);
      orbitDust *= 0.5 + 0.5 * sin(uPhase * 3.0 + a * 5.0);
    }

    // -- motes and streams ---------------------------------------------------
    // One mote per sector of the circle, so each pixel looks at one mote, not
    // all of them. They travel in to the centre while he listens, out while
    // he speaks, and turn with the ring while he thinks; on the way they
    // stretch into thin streaks along their path.
    float motes = 0.0;
    if (uQuality > 0.3) {
      const float N = 44.0;
      float turn = uClocks.w * 0.35 * (1.0 - abs(uFlow));
      float am = mod(a - turn + PI, TAU);
      float s = floor(am / TAU * N);
      float h = hash1(s + 1.0);
      float h2 = hash1(s + 17.0);
      float h3 = hash1(s + 31.0);
      // Fewer of them on a machine that cannot keep up.
      if (h3 < 0.35 + 0.6 * uQuality) {
        float tt = fract(uClocks.w * (0.10 + 0.12 * h) + h2);
        float rOut = mix(0.42, 1.06, tt);
        float rIn  = mix(1.06, 0.42, tt);
        float rr = mix(rIn, rOut, clamp(uFlow * 0.5 + 0.5, 0.0, 1.0));
        float ma = (s + 0.5 + sin(uClocks.w * (0.6 + h) + h2 * 6.0) * 0.22) / N * TAU - PI + turn;
        vec2 dir = vec2(cos(ma), sin(ma));
        vec2 dp = p - dir * rr;
        float along = dot(dp, dir);
        float across = dot(dp, vec2(-dir.y, dir.x));
        float size = 0.006 + 0.007 * h2;
        float stretch = 1.0 + 3.5 * abs(uFlow) * step(0.6, h);
        float fade = smoothstep(0.0, 0.15, tt) * (1.0 - smoothstep(0.75, 1.0, tt));
        float twinkle = 0.65 + 0.35 * sin(uPhase * 7.0 + h * 40.0);
        motes = exp(-pow(along / (size * stretch), 2.0) - pow(across / size, 2.0)) * fade * twinkle * 0.9;
      }
    }

    // -- pulses round the ring -----------------------------------------------
    // While he thinks, two packets of light chase round the rim; while he
    // speaks they run as strong as his voice (uEnergy is real signal only).
    float pulseAmt = uThink * 0.6 + uSpeak * (0.1 + uEnergy * 0.9);
    float pA = uClocks.z * 1.7;
    float d1 = wrapA(a - pA);
    float d2 = wrapA(a - pA - PI);
    float packet = smoothstep(-0.9, 0.0, d1) * (1.0 - smoothstep(0.0, 0.05, d1))
                 + smoothstep(-0.9, 0.0, d2) * (1.0 - smoothstep(0.0, 0.05, d2));
    float rimPulse = packet * band(r, R - 0.012, 0.03) * pulseAmt;

    // -- the voice round the logo ----------------------------------------------
    // Spectral columns standing on a thin circle just outside the logo's own
    // ring: the microphone while he listens, his output while he speaks,
    // nothing otherwise. In silence only the circle, still and faint.
    const float COLS = ${BANDS * 2}.0;
    float colCell = fract((a + PI) / TAU * COLS);
    float colA = (floor((a + PI) / TAU * COLS) + 0.5) / COLS * TAU - PI;
    float sp = specAt(colA) * (uListen * 0.85 + uSpeak);
    float colMask = smoothstep(0.18, 0.32, colCell) * (1.0 - smoothstep(0.68, 0.82, colCell));
    float colLen = sp * 0.095;
    float column = colMask * step(uWaveR, r) * (1.0 - smoothstep(uWaveR + colLen - 0.006, uWaveR + colLen, r))
                 * step(0.004, colLen) * (0.35 + sp * 1.1);
    float wave = band(r, uWaveR, 0.0035) * (0.30 + uEnergy * 0.6) + column;

    float layers = (halo + flare + segRing + comets * 1.6 + orbitDust * 0.7
                  + motes + rimPulse * 0.45 + wave) * kLayers;

    float v = (outer + wall + edge + coreEdge) * kOutline
            + dust * kDust
            + radar
            + lines * kLines
            + coreTex + pulse
            + bloom * kGlow * (1.0 + 0.35 * uListen)
            + bodyFill
            + layers;

    // The moving highlights run hot; the body of the ring keeps its hue.
    vec3 col = mix(uColor, uHot,
      clamp(edge * 1.3 + radar * 0.7 + pulse * 0.5 + dust * 0.4
            + flare * 0.8 + lit * segRing * 0.7 + comets * 1.0 + motes * 0.6
            + rimPulse * 0.5 + column * sp * 0.8, 0.0, 1.0));

    v *= uGlow;

    // Radial reveal on power-up: the ring assembles from the centre outward.
    v *= smoothstep(0.0, 0.35, uOpen - r * 0.45);

    // Brightness authority for the whole orb, applied last so it scales the
    // finished image rather than any one term. 1.0 is the authored look.
    v *= uIntensity;

    gl_FragColor = vec4(col * v, v);
  }
`

/** The plane's half-width in world units. */
const HALF = 2.7
/** Radius, in the shader's own field units, at which the ring is drawn. */
const RING_R = 0.74
/*
 * The ring's diameter is a fraction of the SHORTER viewport dimension
 * (drive.fit: Scene's FIT_FULL, or FIT_COMPACT in the panel's emblem).
 *
 * Framing has to be driven by the viewport rather than by a constant, because
 * the plane is a fixed size in world units while the frame is not: the same
 * scale that leaves a comfortable margin on a 16:9 monitor runs the ring off
 * both edges of a portrait window.
 */
/** The voice wave's radius, in field units, until the logo has been measured. */
const WAVE_R = 0.32

export function Core({ drive }: { drive: Drive }) {
  const mat = useRef<THREE.ShaderMaterial>(null)
  const mesh = useRef<THREE.Mesh>(null)
  const viewport = useThree((s) => s.viewport)

  const uniforms = useMemo(
    () => ({
      // Starts on the brand orange; it eases to the phase colour from here.
      uColor: { value: new THREE.Color('#ff7a00') },
      // Not white — a tinted highlight keeps the hue readable once bloom
      // stacks on top, instead of washing the ring out to a grey band. Warm,
      // to sit with the orange rather than against it.
      uHot: { value: new THREE.Color('#fff0dc') },
      uLevel: { value: 0 },
      uPhase: { value: 0 },
      uOpen: { value: 0 },
      // Field scale, recomputed every frame from the viewport — see below.
      uZoom: { value: 1.2 },
      // Both of these are deliberately identities at their defaults: the ring
      // renders byte for byte as it did before they existed.
      uIntensity: { value: 1 },
      uStyle: { value: 0 },
      // The working screen's layers; at these values they are at rest.
      uListen: { value: 0 },
      uThink: { value: 0 },
      uSpeak: { value: 0 },
      uGlow: { value: 1 },
      uClocks: { value: new THREE.Vector4() },
      uFlow: { value: 0 },
      uQuality: { value: 1 },
      uSpec: { value: new Float32Array(BANDS) },
      uEnergy: { value: 0 },
      uWaveR: { value: WAVE_R },
    }),
    [],
  )
  /** When the logo's ring was last measured, in seconds of clock time. */
  const measured = useRef(-1)

  useFrame((state, dt) => {
    if (!mat.current || !mesh.current) return
    const u = mat.current.uniforms
    const r = drive.reactor

    mesh.current.visible = r.visible
    // Scaling the mesh rather than the shader's field. The ring sits at a fixed
    // radius inside a fixed quad with dark margin around it, so zooming the
    // field out would push the ring past the quad's own edge and cut it off in
    // a square; moving the quad takes the margin along with it.
    mesh.current.scale.setScalar(r.scale)

    const fit = Math.min(viewport.width, viewport.height)
    u.uZoom.value = (RING_R * HALF) / (drive.fit * 0.5 * fit)
    u.uLevel.value += (drive.level - u.uLevel.value) * Math.min(1, dt * 8)
    // Accumulated, not derived from elapsed time scaled by level — scaling the
    // clock would rewrite all the turbulence that has already happened, and the
    // edge would boil harder the longer the tab had been open. The spin
    // multiplier rides on the same accumulator for the same reason.
    u.uPhase.value += dt * (0.5 + u.uLevel.value * 0.7) * r.spin
    u.uOpen.value += (drive.open - u.uOpen.value) * Math.min(1, dt * 1.6)
    u.uIntensity.value = r.intensity
    u.uStyle.value = r.style
    ;(u.uColor.value as THREE.Color).lerp(r.color, Math.min(1, dt * 2.5))

    const c = drive.core
    u.uListen.value = c.listen
    u.uThink.value = c.think
    u.uSpeak.value = c.speak
    u.uGlow.value = c.glow
    u.uFlow.value = c.flow
    // Reduced motion: below both thresholds in the shader, so no motes and no
    // comets — the rings still turn, slowly (Scene's pace).
    u.uQuality.value = drive.still ? 0.25 : drive.quality
    ;(u.uClocks.value as THREE.Vector4).set(
      drive.clocks.segments,
      drive.clocks.comets,
      drive.clocks.pulse,
      drive.clocks.motes,
    )
    // The bands are already eased by the pump; copied, not re-smoothed.
    const bands = u.uSpec.value as Float32Array
    let sum = 0
    for (let i = 0; i < BANDS; i++) {
      bands[i] = spectrum.bands[i]
      sum += bands[i]
    }
    u.uEnergy.value = Math.min(1, (sum / BANDS) * 1.6)

    // The wave sits just outside the logo's own ring (Hud's .core-state),
    // whose size is CSS's, not the scene's: measured twice a second, which
    // also catches it appearing after the start-up and any resize.
    const now = state.clock.elapsedTime
    if (now - measured.current > 0.5) {
      measured.current = now
      const box = document.querySelector('.core-state')?.getBoundingClientRect()
      if (box?.width) {
        // Field units per CSS pixel, out at the reactor's plane.
        const perPx = (viewport.width / state.size.width / (HALF * r.scale)) * u.uZoom.value
        // The ring in .cs-rings is r=96 of a 200 view box; 10px clear of it.
        const ringPx = box.width * 0.48 + 10
        u.uWaveR.value = Math.min(0.44, Math.max(0.26, ringPx * perPx))
      }
    }
  })

  return (
    <mesh ref={mesh} frustumCulled={false}>
      {/* One quad. The ring lives entirely in the fragment shader, so there is
          no geometry to tessellate and nothing to displace. */}
      <planeGeometry args={[5.4, 5.4]} />
      <shaderMaterial
        ref={mat}
        uniforms={uniforms}
        vertexShader={vertex}
        fragmentShader={fragment}
        transparent
        blending={THREE.AdditiveBlending}
        depthWrite={false}
      />
    </mesh>
  )
}
