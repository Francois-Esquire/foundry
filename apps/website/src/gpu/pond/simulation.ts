import { clampDestination, createBounds } from "./bounds";
import { advanceBuoyancy, createFloatState } from "./buoyancy";
import { advanceBoat, createBoat, setDestination } from "./motion";
import type { PondSettings } from "./params";
import {
  advanceRipples,
  configureRipples,
  createRipples,
  disturbRipples,
  initializeWater,
  SIMULATION_STEP,
  sampleRipples,
} from "./ripples";

export function createSimulation(settings: PondSettings, aspect = 1.5) {
  const bounds = createBounds(settings, aspect);
  const boat = createBoat();
  const ripples = createRipples(bounds);
  initializeWater(ripples, 0, settings.ripples);
  const floating = createFloatState(
    sampleRipples(ripples, boat.x, boat.z).height
  );
  return {
    boat,
    bounds,
    floating,
    remainder: 0,
    ripples,
    sample: (x: number, z: number) => sampleRipples(ripples, x, z),
    time: 0,
  };
}
export type Simulation = ReturnType<typeof createSimulation>;

export function chooseDestination(sim: Simulation, x: number, z: number): void {
  setDestination(sim.boat, x, z, sim.bounds);
  // The hull needs turning room, but a surface ripple belongs at the tap.
  if (sim.bounds.fullCanvas) {
    disturbRipples(sim.ripples, x, z);
  } else {
    disturbRipples(sim.ripples, sim.boat.targetX, sim.boat.targetZ);
  }
}

export function configureSimulation(
  sim: Simulation,
  settings: PondSettings,
  aspect: number
): void {
  const old = sim.bounds;
  if (
    old.aspect === aspect &&
    old.fullCanvas === (settings.waterMode === "Full canvas") &&
    (old.fullCanvas || old.radius === settings.innerRadius)
  ) {
    return;
  }
  sim.bounds = createBounds(settings, aspect);
  const b = sim.boat;
  // Only an explicit boundary/viewport change can relocate the boat. Ordinary
  // sailing still uses forward steering through the padded boundary.
  const [x, z] = clampDestination(b.x, b.z, sim.bounds);
  const relocated = x !== b.x || z !== b.z;
  if (relocated) {
    b.x = x;
    b.z = z;
    b.speed = 0;
    b.turnRate = 0;
    Object.assign(sim.floating, createFloatState(sim.sample(x, z).height));
  }
  const { arrived } = b;
  setDestination(b, b.targetX, b.targetZ, sim.bounds);
  b.arrived = arrived;
  if (arrived) {
    b.targetX = b.x;
    b.targetZ = b.z;
  }
  if (
    old.fullCanvas !== sim.bounds.fullCanvas ||
    (sim.bounds.fullCanvas && old.aspect !== aspect)
  ) {
    configureRipples(sim.ripples, sim.bounds);
    initializeWater(sim.ripples, sim.time, settings.ripples);
    Object.assign(sim.floating, createFloatState(sim.sample(b.x, b.z).height));
  }
}

export function advanceSimulation(
  sim: Simulation,
  dt: number,
  settings: PondSettings
): void {
  sim.remainder += Math.min(dt, 0.1);
  while (sim.remainder >= SIMULATION_STEP) {
    sim.time += SIMULATION_STEP;
    advanceBoat(sim.boat, SIMULATION_STEP, settings, sim.time, sim.bounds);
    const b = sim.boat;
    advanceBuoyancy(
      sim.floating,
      b.x,
      b.z,
      b.heading,
      b.speed,
      b.heel,
      SIMULATION_STEP,
      settings.damping,
      sim.sample
    );
    advanceRipples(
      sim.ripples,
      b,
      sim.floating,
      sim.time,
      settings.ripples,
      settings.wakeStrength
    );
    sim.remainder -= SIMULATION_STEP;
  }
}
