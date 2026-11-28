import type { WaterSample } from "../shaders/water/waves";

export interface FloatState {
  height: number;
  pitch: number;
  pitchSpeed: number;
  roll: number;
  rollSpeed: number;
  verticalSpeed: number;
}

export function createFloatState(height = 0): FloatState {
  return {
    height,
    pitch: 0,
    pitchSpeed: 0,
    roll: 0,
    rollSpeed: 0,
    verticalSpeed: 0,
  };
}

const SUPPORTS = [
  [-0.45, -0.18],
  [-0.45, 0.18],
  [0.45, -0.18],
  [0.45, 0.18],
] as const;
const DRAFT = 0.12;
const GRAVITY = 7.8;
const PITCH_INERTIA = 0.22;
const ROLL_INERTIA = 0.08;

/** Four submerged supports approximate displaced volume; unit mass, equilibrium draft 0.12.
 * Forces act only while wet. Their lever arms produce pitch and roll, with drag
 * relative to the moving water. Caller advances at a fixed 120 Hz.
 */
export function advanceBuoyancy(
  state: FloatState,
  x: number,
  z: number,
  heading: number,
  speed: number,
  turnHeel: number,
  dt: number,
  damping: number,
  sample: (x: number, z: number) => WaterSample
): void {
  let lift = -GRAVITY;
  let pitchTorque = 0;
  let rollTorque = 0;
  const cosHeading = Math.cos(heading);
  const sinHeading = Math.sin(heading);
  const sinPitch = Math.sin(state.pitch);
  const cosPitch = Math.cos(state.pitch);
  const sinRoll = Math.sin(state.roll);
  const cosRoll = Math.cos(state.roll);
  for (const [sx, sz] of SUPPORTS) {
    const localX = sx * cosPitch + sz * sinRoll * sinPitch;
    const localZ = sz * cosRoll;
    const supportHeight =
      state.height + sx * sinPitch - sz * sinRoll * cosPitch;
    const water = sample(
      x + localX * cosHeading - localZ * sinHeading,
      z + localX * sinHeading + localZ * cosHeading
    );
    const depth = Math.max(
      0,
      Math.min(DRAFT * 3, DRAFT + water.height - supportHeight)
    );
    const pointSpeed =
      state.verticalSpeed +
      sx * cosPitch * state.pitchSpeed -
      sz * cosRoll * cosPitch * state.rollSpeed;
    const waterSpeed =
      water.velocity +
      speed * (water.slopeX * cosHeading + water.slopeZ * sinHeading);
    const wet = Math.min(1, depth / DRAFT);
    const force =
      ((GRAVITY * depth) / DRAFT -
        5.2 * damping * (pointSpeed - waterSpeed) * wet) /
      SUPPORTS.length;
    lift += force;
    pitchTorque += localX * force;
    rollTorque -= localZ * force;
  }
  // Forward flow resists angular motion as the hull pushes through water.
  // This keeps a strong bow wave from exciting repeated pitch/roll swings.
  const angularDamping = damping + Math.abs(speed) * 0.35;
  state.verticalSpeed += lift * dt;
  state.pitchSpeed +=
    (pitchTorque / PITCH_INERTIA - 1.8 * angularDamping * state.pitchSpeed) *
    dt;
  state.rollSpeed +=
    (rollTorque / ROLL_INERTIA +
      turnHeel * 10 -
      2.2 * angularDamping * state.rollSpeed) *
    dt;
  state.height += state.verticalSpeed * dt;
  state.pitch += state.pitchSpeed * dt;
  state.roll += state.rollSpeed * dt;
}
