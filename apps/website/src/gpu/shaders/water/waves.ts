/**
 * The CPU counterpart of water/waves.wgsl: the water's height, slopes and
 * vertical velocity at a point, over the shared spectrum (spectrum.ts),
 * for buoyancy and picking.
 */
import { WATER_WAVES } from "./spectrum";

/**
 * Each wave's phase offset, a wave's index times it: the golden angle, so
 * no two waves start in step (waves.wgsl's `sampleWaves` uses the same).
 */
export const WAVE_PHASE = 2.399_963;

export interface WaterSample {
  height: number;
  slopeX: number;
  slopeZ: number;
  velocity: number;
}

export function sampleWater(
  x: number,
  z: number,
  time: number,
  strength: number
): WaterSample {
  let height = 0;
  let slopeX = 0;
  let slopeZ = 0;
  let velocity = 0;
  for (const [i, wave] of WATER_WAVES.entries()) {
    const [kx, kz, frequency, amplitude] = wave;
    const phase = kx * x + kz * z - frequency * time + i * WAVE_PHASE;
    const a = amplitude * strength;
    const derivative = a * Math.cos(phase);
    height += a * Math.sin(phase);
    slopeX += derivative * kx;
    slopeZ += derivative * kz;
    velocity -= derivative * frequency;
  }
  return { height, slopeX, slopeZ, velocity };
}
