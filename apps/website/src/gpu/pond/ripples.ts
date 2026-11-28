import type { WaterSample } from "../shaders/water/waves";
import type { NavigationBounds } from "./bounds";
import {
  DEFAULT_BOUNDS,
  pondRadius,
  WATER_OFFSET,
  WATER_PROJECTION,
} from "./bounds";
import type { FloatState } from "./buoyancy";
import type { Boat } from "./motion";
import { configureWind, createWind, sampleWind } from "./wind";

export const RIPPLE_SIZE = 96;
const RIPPLE_SPAN = 8.6;
export const SIMULATION_STEP = 1 / 120;
const WAVE_STEP = (1.45 * SIMULATION_STEP) ** 2;
const HULL_DISPLACEMENT = 0.45;
const WAVE_COUPLING = 1.5;
// Bound the stylized pressure head so fast turns cannot overwhelm buoyancy.
const MAX_SPEED_HEAD = 0.55;
const PRESSURE_RESPONSE = 1 - Math.exp(-SIMULATION_STEP * 12);
const PRESSURE_GAIN = 0.065;

export function createRipples(bounds = DEFAULT_BOUNDS) {
  const cells = RIPPLE_SIZE * RIPPLE_SIZE;
  const r = {
    centerZ: 0,
    damping: new Float32Array(cells),
    data: new Float32Array(cells * 2),
    height: new Float32Array(cells),
    hullLoad: new Float32Array(cells),
    initialized: false,
    next: new Float32Array(cells),
    occupancy: new Float32Array(cells),
    olderPressure: new Float32Array(cells),
    pressure: new Float32Array(cells),
    previous: new Float32Array(cells),
    spanX: RIPPLE_SPAN,
    spanZ: RIPPLE_SPAN,
    wet: new Uint8Array(cells),
    wind: createWind(RIPPLE_SIZE),
    windExposure: new Float32Array(cells),
  };
  configureRipples(r, bounds);
  return r;
}
export type Ripples = ReturnType<typeof createRipples>;

export function configureRipples(r: Ripples, bounds: NavigationBounds): void {
  r.spanX = bounds.fullCanvas
    ? Math.max(RIPPLE_SPAN, bounds.height * bounds.aspect + 2)
    : RIPPLE_SPAN;
  r.spanZ = bounds.fullCanvas
    ? Math.max(RIPPLE_SPAN, bounds.height / WATER_PROJECTION + 2)
    : RIPPLE_SPAN;
  r.centerZ = bounds.fullCanvas ? -WATER_OFFSET / WATER_PROJECTION : 0;
  r.height.fill(0);
  r.previous.fill(0);
  r.next.fill(0);
  r.pressure.fill(0);
  r.olderPressure.fill(0);
  r.occupancy.fill(0);
  r.windExposure.fill(1);
  r.hullLoad.fill(0);
  r.data.fill(0);
  r.initialized = false;
  for (let z = 0; z < RIPPLE_SIZE; z += 1) {
    for (let x = 0; x < RIPPLE_SIZE; x += 1) {
      const wx = (x / (RIPPLE_SIZE - 1) - 0.5) * r.spanX;
      const wz = (z / (RIPPLE_SIZE - 1) - 0.5) * r.spanZ + r.centerZ;
      const shore = bounds.fullCanvas
        ? Math.min(
            r.spanX / 2 - Math.abs(wx),
            r.spanZ / 2 - Math.abs(wz - r.centerZ)
          )
        : pondRadius(Math.atan2(wz, wx)) - Math.hypot(wx, wz);
      const i = z * RIPPLE_SIZE + x;
      r.wet[i] = shore > 0 ? 1 : 0;
      r.damping[i] = Math.exp(
        -SIMULATION_STEP * (0.85 + 8 * Math.max(0, 1 - shore / 0.45))
      );
    }
  }
  configureWind(r.wind, RIPPLE_SIZE, r.spanX, r.spanZ, r.centerZ, r.wet);
}

/** Seed the full surface, including its velocity, before the first frame. */
export function initializeWater(
  r: Ripples,
  time: number,
  strength: number
): void {
  sampleWind(r.wind, r.wind.current, time, strength);
  sampleWind(r.wind, r.wind.previous, time - SIMULATION_STEP, strength);
  r.wind.strength = strength;
  r.height.set(r.wind.current);
  r.previous.set(r.wind.previous);
}

export function rippleGrid(r: Ripples): number[] {
  return [RIPPLE_SIZE, r.spanX, r.spanZ, r.centerZ];
}

/** A finger-sized depression with a raised rim, released into the wave solver.
 * Updating both time slices adds displacement without an artificial velocity spike.
 */
export function disturbRipples(r: Ripples, x: number, z: number): void {
  const cellX = r.spanX / (RIPPLE_SIZE - 1);
  const cellZ = r.spanZ / (RIPPLE_SIZE - 1);
  const radius = Math.max(0.24, Math.max(cellX, cellZ) * 1.5);
  const centerX = (x + r.spanX / 2) / cellX;
  const centerZ = (z - r.centerZ + r.spanZ / 2) / cellZ;
  let localPeak = 0;
  for (
    let iz = Math.max(1, Math.floor(centerZ - (2 * radius) / cellZ));
    iz <= Math.min(RIPPLE_SIZE - 2, Math.ceil(centerZ + (2 * radius) / cellZ));
    iz += 1
  ) {
    for (
      let ix = Math.max(1, Math.floor(centerX - (2 * radius) / cellX));
      ix <=
      Math.min(RIPPLE_SIZE - 2, Math.ceil(centerX + (2 * radius) / cellX));
      ix += 1
    ) {
      localPeak = Math.max(
        localPeak,
        Math.abs(
          r.height[iz * RIPPLE_SIZE + ix] -
            r.wind.current[iz * RIPPLE_SIZE + ix]
        )
      );
    }
  }
  // Repeated taps in one spot weaken as the water is already displaced.
  // Scale the whole impulse together to preserve its depression/rim balance.
  const strength = Math.max(0, 1 - localPeak / 0.075);
  for (let iz = 1; iz < RIPPLE_SIZE - 1; iz += 1) {
    for (let ix = 1; ix < RIPPLE_SIZE - 1; ix += 1) {
      const i = iz * RIPPLE_SIZE + ix;
      if (!r.wet[i]) {
        continue;
      }
      const dx = (ix * cellX - r.spanX / 2 - x) / radius;
      const dz = (iz * cellZ - r.spanZ / 2 + r.centerZ - z) / radius;
      const distance = dx * dx + dz * dz;
      if (distance > 16) {
        continue;
      }
      // The surrounding rise balances the depression's displaced water.
      const impulse = -0.055 * strength * (1 - distance) * Math.exp(-distance);
      const base = r.wind.current[i];
      const height =
        base + Math.max(-0.12, Math.min(0.12, r.height[i] - base + impulse));
      r.previous[i] += height - r.height[i];
      r.height[i] = height;
    }
  }
}

function laplacian(
  r: Ripples,
  field: Float32Array,
  i: number,
  cellX: number,
  cellZ: number,
  hull: boolean,
  nonlinear = false
): number {
  const h = field[i];
  const difference = (neighbor: number) => {
    if (!r.wet[neighbor]) {
      return 0;
    }
    // Symmetric flux lets waves flow around the submerged hull and scatter.
    const permeability = hull
      ? 1 - Math.max(r.occupancy[i], r.occupancy[neighbor])
      : 1;
    // A bounded finite-amplitude correction: a combined crest travels
    // differently from either constituent wave. Use one symmetric face
    // coefficient so exchanged height remains equal and opposite.
    const depth = nonlinear
      ? Math.max(0.6, Math.min(1.4, 1 + WAVE_COUPLING * (h + field[neighbor])))
      : 1;
    return (field[neighbor] - h) * permeability * depth;
  };
  return (
    (difference(i - 1) + difference(i + 1)) / (cellX * cellX) +
    (difference(i - RIPPLE_SIZE) + difference(i + RIPPLE_SIZE)) /
      (cellZ * cellZ)
  );
}

function updateHull(
  r: Ripples,
  boat: Boat,
  floating: FloatState,
  wakeStrength: number
): void {
  const cellX = r.spanX / (RIPPLE_SIZE - 1);
  const cellZ = r.spanZ / (RIPPLE_SIZE - 1);
  const c = Math.cos(boat.heading);
  const s = Math.sin(boat.heading);
  // The waterline plane uses the same roll-then-pitch transform as the hull.
  const pitch = Math.tan(floating.pitch);
  const roll = Math.tan(floating.roll) / Math.cos(floating.pitch);
  const speedHead =
    Math.min(boat.speed * boat.speed, MAX_SPEED_HEAD) * PRESSURE_GAIN;
  const contactDepth = (along: number, across: number) => {
    const water = sampleRipples(
      r,
      boat.x + along * c - across * s,
      boat.z + along * s + across * c
    );
    return (
      0.12 + water.height - floating.height - along * pitch + across * roll
    );
  };
  // Shelter belongs to the wet hull as a whole. Toggling it separately in
  // every passing trough would turn the wind source into a wave pump.
  const immersed = Math.max(
    0,
    Math.min(
      1,
      Math.max(
        contactDepth(-0.45, -0.18),
        contactDepth(-0.45, 0.18),
        contactDepth(0.45, -0.18),
        contactDepth(0.45, 0.18)
      ) / 0.12
    )
  );
  for (let z = 1; z < RIPPLE_SIZE - 1; z += 1) {
    for (let x = 1; x < RIPPLE_SIZE - 1; x += 1) {
      const i = z * RIPPLE_SIZE + x;
      const dx = x * cellX - r.spanX / 2 - boat.x;
      const dz = z * cellZ - r.spanZ / 2 + r.centerZ - boat.z;
      const along = dx * c + dz * s;
      const across = dz * c - dx * s;
      // Match the pointed bow and fuller stern of the rendered hull.
      const beam = 0.24 * (1 - 0.3 * Math.max(-1, Math.min(1, along / 0.62)));
      const footprint = Math.max(
        0,
        1 - (along / 0.62) ** 2 - (across / beam) ** 2
      );
      const draft = Math.max(
        0,
        Math.min(
          0.36,
          0.12 + r.height[i] - floating.height - along * pitch + across * roll
        )
      );
      const pressure = Math.fround(footprint * footprint * draft);
      // Acceleration of displaced volume creates the wake, including when
      // a stationary hull pitches or heaves in an incoming wave.
      const change = r.initialized
        ? pressure - 2 * r.pressure[i] + r.olderPressure[i]
        : 0;
      r.next[i] = change * HULL_DISPLACEMENT;
      r.olderPressure[i] = r.initialized ? r.pressure[i] : pressure;
      r.pressure[i] = pressure;
      const submerged = Math.min(1, draft / 0.12);
      const edge = Math.min(1, footprint / 0.35);
      r.occupancy[i] = edge * edge * (3 - 2 * edge) * submerged * 0.96;
      // Incoming waves must travel around the hull, not be regenerated
      // from the wind template on its sheltered side every step.
      const distance = Math.hypot(along / 1.1, across / 0.8);
      const exposure = Math.max(0, Math.min(1, distance - 0.6));
      r.windExposure[i] =
        1 - (1 - exposure * exposure * (3 - 2 * exposure)) * immersed;
      // A moving pressure load parts the surface at the bow and leaves a
      // trailing trough. Its spatial flux enters the same wave equation,
      // so displaced water propagates, scatters and rocks the boat.
      // Sweep the bow ridge back toward both shoulders, with a rounded
      // center so turning never produces a cusp in the surface.
      const shoulder = Math.sqrt(across * across + 0.0064) - 0.08;
      const bow = Math.max(
        0,
        1 - ((along - 0.7 + shoulder * 0.9) / 0.28) ** 2 - (across / 0.5) ** 2
      );
      const stern = Math.max(
        0,
        1 - ((along + 0.65) / 0.42) ** 2 - (across / 0.32) ** 2
      );
      const load =
        (footprint * footprint * 0.2 + stern * stern * 0.6 - bow * bow) *
        submerged *
        speedHead *
        wakeStrength;
      // Let the load build and release smoothly as waves wet the bow.
      r.hullLoad[i] += (load - r.hullLoad[i]) * PRESSURE_RESPONSE;
    }
  }
}

/** One driven height field. Wind, displaced hull volume, and clicks all enter
 * this solver; there is no independent background wave added after simulation.
 */
export function advanceRipples(
  r: Ripples,
  boat: Boat,
  floating: FloatState,
  time: number,
  strength: number,
  wakeStrength = 1
): void {
  const cellX = r.spanX / (RIPPLE_SIZE - 1);
  const cellZ = r.spanZ / (RIPPLE_SIZE - 1);
  const { wind } = r;
  wind.strength +=
    (strength - wind.strength) * (1 - Math.exp(-SIMULATION_STEP * 4));
  sampleWind(wind, wind.next, time, wind.strength);
  updateHull(r, boat, floating, wakeStrength);
  // Full-canvas water has open, driven edges beyond the visible viewport.
  for (let edge = 0; edge < RIPPLE_SIZE; edge += 1) {
    for (const i of [
      edge,
      (RIPPLE_SIZE - 1) * RIPPLE_SIZE + edge,
      edge * RIPPLE_SIZE,
      edge * RIPPLE_SIZE + RIPPLE_SIZE - 1,
    ]) {
      r.next[i] = wind.next[i];
    }
  }
  for (let z = 1; z < RIPPLE_SIZE - 1; z += 1) {
    for (let x = 1; x < RIPPLE_SIZE - 1; x += 1) {
      const i = z * RIPPLE_SIZE + x;
      if (!r.wet[i]) {
        r.next[i] = 0;
        continue;
      }
      const damping = r.damping[i];
      // A discrete forcing source sustains the chosen wind spectrum. Hull
      // permeability affects the real surface, never this external source.
      const drive =
        wind.next[i] -
        wind.current[i] -
        (wind.current[i] - wind.previous[i]) * damping -
        WAVE_STEP * laplacian(r, wind.current, i, cellX, cellZ, false);
      r.next[i] +=
        r.height[i] +
        (r.height[i] - r.previous[i]) * damping +
        WAVE_STEP *
          (laplacian(r, r.height, i, cellX, cellZ, true, true) +
            laplacian(r, r.hullLoad, i, cellX, cellZ, true)) +
        drive * r.windExposure[i];
    }
  }
  const old = r.previous;
  r.previous = r.height;
  r.height = r.next;
  r.next = old;
  const oldWind = wind.previous;
  wind.previous = wind.current;
  wind.current = wind.next;
  wind.next = oldWind;
  r.initialized = true;
}

/** Identical bilinear sampling and derivatives to waterAt() in pond.wgsl. */
export function sampleRipples(r: Ripples, x: number, z: number): WaterSample {
  const gx = Math.max(
    0,
    Math.min(RIPPLE_SIZE - 1.001, (x / r.spanX + 0.5) * (RIPPLE_SIZE - 1))
  );
  const gz = Math.max(
    0,
    Math.min(
      RIPPLE_SIZE - 1.001,
      ((z - r.centerZ) / r.spanZ + 0.5) * (RIPPLE_SIZE - 1)
    )
  );
  const ix = Math.floor(gx);
  const iz = Math.floor(gz);
  const fx = gx - ix;
  const fz = gz - iz;
  const i = iz * RIPPLE_SIZE + ix;
  const a = r.height[i];
  const b = r.height[i + 1];
  const c = r.height[i + RIPPLE_SIZE];
  const d = r.height[i + RIPPLE_SIZE + 1];
  const height =
    (a * (1 - fx) + b * fx) * (1 - fz) + (c * (1 - fx) + d * fx) * fz;
  const before =
    (r.previous[i] * (1 - fx) + r.previous[i + 1] * fx) * (1 - fz) +
    (r.previous[i + RIPPLE_SIZE] * (1 - fx) +
      r.previous[i + RIPPLE_SIZE + 1] * fx) *
      fz;
  return {
    height,
    slopeX: (((b - a) * (1 - fz) + (d - c) * fz) * (RIPPLE_SIZE - 1)) / r.spanX,
    slopeZ: (((c - a) * (1 - fx) + (d - b) * fx) * (RIPPLE_SIZE - 1)) / r.spanZ,
    velocity: (height - before) / SIMULATION_STEP,
  };
}

export function rippleData(r: Ripples): Float32Array<ArrayBuffer> {
  for (let i = 0; i < r.height.length; i += 1) {
    r.data[i * 2] = r.height[i];
    r.data[i * 2 + 1] = (r.height[i] - r.previous[i]) / SIMULATION_STEP;
  }
  return r.data;
}
