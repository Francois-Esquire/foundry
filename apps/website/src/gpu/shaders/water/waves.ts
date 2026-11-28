/**
 * Shared water surface sample types and wave phase constant for the pond
 * buoyancy simulation and water shaders.
 */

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
