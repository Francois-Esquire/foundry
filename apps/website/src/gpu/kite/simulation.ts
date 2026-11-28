import type { Vec3 } from "./camera";
import type { KiteSettings } from "./params";

export const STRING_NODES = 44;
export const TAIL_NODES = 12;
export const TOTAL_NODES = STRING_NODES + TAIL_NODES;

const SIMULATION_STEP = 1 / 120;

/** 3D world position of the top of the foreground anchor fence picket on Fold 2's right edge. */
export const FENCE_ANCHOR: Vec3 = { x: 0.98, y: 0.85, z: -0.58 };

/** Resting 3D world position of the kite high in Fold 1's open sky. */
const KITE_HOME: Vec3 = { x: 1.42, y: 3.85, z: 0.58 };

export interface KiteState {
  bank: number;
  pitch: number;
  pos: Vec3;
  tugEnergy: number;
  vel: Vec3;
  yaw: number;
}

export interface KiteSimulation {
  /** Packed vec4f array: [0..STRING_NODES-1] string, [STRING_NODES..TOTAL_NODES-1] tail. */
  data: Float32Array<ArrayBuffer>;
  kite: KiteState;
  remainder: number;
  tail: Vec3[];
  tailVel: Vec3[];
  time: number;
}

export function createKiteSimulation(): KiteSimulation {
  const pos: Vec3 = { ...KITE_HOME };
  const tail: Vec3[] = [];
  const tailVel: Vec3[] = [];
  for (let i = 0; i < TAIL_NODES; i += 1) {
    const t = i / (TAIL_NODES - 1);
    tail.push({
      x: pos.x + t * 0.65,
      y: pos.y - 0.16 - t * 0.42,
      z: pos.z + t * 0.18,
    });
    tailVel.push({ x: 0, y: 0, z: 0 });
  }
  const sim: KiteSimulation = {
    data: new Float32Array(TOTAL_NODES * 4),
    kite: {
      bank: 0,
      pitch: 0.18,
      pos,
      tugEnergy: 0,
      vel: { x: 0, y: 0, z: 0 },
      yaw: -0.35,
    },
    remainder: 0,
    tail,
    tailVel,
    time: 0,
  };
  packNodes(sim, 1);
  return sim;
}

export function tugKite(sim: KiteSimulation, impulse = 1): void {
  sim.kite.vel.y += 1.45 * impulse;
  sim.kite.vel.x -= 0.75 * impulse;
  sim.kite.tugEnergy = Math.min(2.2, sim.kite.tugEnergy + 1.1 * impulse);
}

function stepKite(
  sim: KiteSimulation,
  dt: number,
  settings: KiteSettings
): void {
  const { kite } = sim;
  const t = sim.time;
  const { wind } = settings;

  // Gentle afternoon gusts drifting left-to-right (matching Little Pond).
  const gust =
    (0.65 * Math.sin(t * 0.62) +
      0.35 * Math.sin(t * 1.47 + 1.1) +
      0.18 * Math.sin(t * 2.9 + 0.4)) *
    wind;
  const thermal =
    (0.55 * Math.sin(t * 0.48 + 0.7) + 0.25 * Math.cos(t * 1.18)) * wind;

  // Figure-8 hovering target in the upper-right sky.
  const targetX = KITE_HOME.x + 0.34 * Math.sin(t * 0.52) + gust * 0.22;
  const targetY =
    KITE_HOME.y +
    0.26 * Math.sin(t * 0.84 + 0.5) +
    thermal * 0.18 +
    kite.tugEnergy * 0.14;
  const targetZ = KITE_HOME.z + 0.24 * Math.cos(t * 0.44);

  const spring = 3.2;
  const damping = 2.4;
  kite.vel.x += ((targetX - kite.pos.x) * spring - kite.vel.x * damping) * dt;
  kite.vel.y += ((targetY - kite.pos.y) * spring - kite.vel.y * damping) * dt;
  kite.vel.z += ((targetZ - kite.pos.z) * spring - kite.vel.z * damping) * dt;

  kite.pos.x += kite.vel.x * dt;
  kite.pos.y += kite.vel.y * dt;
  kite.pos.z += kite.vel.z * dt;

  // Keep the kite gently tethered at its line length from the fence post.
  const dx = kite.pos.x - FENCE_ANCHOR.x;
  const dy = kite.pos.y - FENCE_ANCHOR.y;
  const dz = kite.pos.z - FENCE_ANCHOR.z;
  const dist = Math.hypot(dx, dy, dz);
  const maxLen = 4.2;
  if (dist > maxLen) {
    const scale = maxLen / dist;
    kite.pos.x = FENCE_ANCHOR.x + dx * scale;
    kite.pos.y = FENCE_ANCHOR.y + dy * scale;
    kite.pos.z = FENCE_ANCHOR.z + dz * scale;
  }

  // Gentle sky-plane sway so the kite stays open and flat to the viewer looking up.
  const desiredBank = -kite.vel.x * 0.22 + Math.sin(t * 1.1) * 0.08 * wind;
  const desiredPitch = kite.vel.y * 0.14 + gust * 0.05;
  const desiredYaw = Math.sin(t * 0.65) * 0.09 * wind;
  const orientRate = 1 - Math.exp(-dt * 5.0);
  kite.bank += (desiredBank - kite.bank) * orientRate;
  kite.pitch += (desiredPitch - kite.pitch) * orientRate;
  kite.yaw += (desiredYaw - kite.yaw) * orientRate;

  kite.tugEnergy *= Math.exp(-dt * 2.2);

  // Tail follows the kite's bottom tip with soft trailing waves.
  const tailRootX = kite.pos.x + 0.06;
  const tailRootY = kite.pos.y - 0.19;
  const tailRootZ = kite.pos.z + 0.03;
  const segLen = 0.085;

  const [first] = sim.tail;
  if (first) {
    first.x = tailRootX;
    first.y = tailRootY;
    first.z = tailRootZ;
  }

  for (let i = 1; i < TAIL_NODES; i += 1) {
    const prev = sim.tail[i - 1];
    const curr = sim.tail[i];
    const vel = sim.tailVel[i];
    if (!(prev && curr && vel)) {
      continue;
    }
    const frac = i / (TAIL_NODES - 1);
    const wave =
      Math.sin(t * 5.6 - i * 0.72) * (0.18 + kite.tugEnergy * 0.18) * wind;
    const flutterY = Math.cos(t * 4.3 - i * 0.58) * 0.1 * wind;

    // Wind carries the tail gently down and to the right.
    vel.x += (0.85 * wind + wave * 0.4 - vel.x * 3.8) * dt;
    vel.y += (-0.52 + flutterY - vel.y * 3.8) * dt;
    vel.z += (0.18 * wind + wave * 0.65 - vel.z * 3.8) * dt;

    curr.x += vel.x * dt;
    curr.y += vel.y * dt;
    curr.z += vel.z * dt;

    const sx = curr.x - prev.x;
    const sy = curr.y - prev.y;
    const sz = curr.z - prev.z;
    const len = Math.max(0.0001, Math.hypot(sx, sy, sz));
    curr.x = prev.x + (sx / len) * segLen;
    curr.y = prev.y + (sy / len) * segLen;
    curr.z = prev.z + (sz / len) * segLen;

    // Dampen extreme whip on the tip.
    const damp = 1 - frac * 0.02;
    vel.x *= damp;
    vel.y *= damp;
    vel.z *= damp;
  }
}

function packNodes(sim: KiteSimulation, wind: number): void {
  const { data, kite, time } = sim;
  const ax = FENCE_ANCHOR.x;
  const ay = FENCE_ANCHOR.y;
  const az = FENCE_ANCHOR.z;
  const bx = kite.pos.x - 0.04;
  const by = kite.pos.y - 0.04;
  const bz = kite.pos.z;

  // Sweeping C-arc bow to the left across the two folds.
  const bowScale =
    (1.05 + 0.14 * Math.sin(time * 0.78) * wind) *
    (1 - Math.min(0.45, kite.tugEnergy * 0.22));
  const tugRipple = kite.tugEnergy * 0.09;

  for (let i = 0; i < STRING_NODES; i += 1) {
    const u = i / (STRING_NODES - 1);
    // Asymmetric bell curve: fuller bow in the upper-middle of the line.
    const arch = Math.sin(Math.PI * u) * (0.75 + 0.45 * Math.sin(Math.PI * u));
    const ripple =
      Math.sin(u * 12 - time * 9.5) * Math.sin(Math.PI * u) * tugRipple;
    const sway =
      Math.sin(u * 3.2 - time * 1.4) * Math.sin(Math.PI * u) * 0.06 * wind;

    const x = ax + (bx - ax) * u - arch * bowScale + ripple + sway;
    const y = ay + (by - ay) * u + Math.sin(Math.PI * u) * 0.14;
    const z = az + (bz - az) * u - arch * 0.32 + sway * 0.5;

    const offset = i * 4;
    data[offset] = x;
    data[offset + 1] = y;
    data[offset + 2] = z;
    data[offset + 3] = u;
  }

  for (let i = 0; i < TAIL_NODES; i += 1) {
    const node = sim.tail[i];
    if (!node) {
      continue;
    }
    const offset = (STRING_NODES + i) * 4;
    data[offset] = node.x;
    data[offset + 1] = node.y;
    data[offset + 2] = node.z;
    data[offset + 3] = i / (TAIL_NODES - 1);
  }
}

export function advanceKiteSimulation(
  sim: KiteSimulation,
  dt: number,
  settings: KiteSettings
): void {
  sim.remainder += Math.min(dt, 0.1);
  while (sim.remainder >= SIMULATION_STEP) {
    sim.time += SIMULATION_STEP;
    stepKite(sim, SIMULATION_STEP, settings);
    sim.remainder -= SIMULATION_STEP;
  }
  packNodes(sim, settings.wind);
}
