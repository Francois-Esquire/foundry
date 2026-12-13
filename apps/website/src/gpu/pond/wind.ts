import { WATER_WAVES } from "../shaders/water/spectrum";
import { WAVE_PHASE } from "../shaders/water/waves";

/** Wind is a forcing source for the water solver, never an extra rendered surface. */
export function createWind(size: number, columns = size) {
  const cells = columns * size;
  return {
    current: new Float32Array(cells),
    modes: WATER_WAVES.map((wave) => ({
      cosine: new Float32Array(cells),
      frequency: wave[2],
      sine: new Float32Array(cells),
    })),
    next: new Float32Array(cells),
    previous: new Float32Array(cells),
    strength: 0,
  };
}
export type Wind = ReturnType<typeof createWind>;

export function configureWind(
  wind: Wind,
  size: number,
  spanX: number,
  spanZ: number,
  centerZ: number,
  wet: Uint8Array
): void {
  const columns = wet.length / size;
  const cellX = spanX / (columns - 1);
  const cellZ = spanZ / (size - 1);
  for (const [index, wave] of WATER_WAVES.entries()) {
    const [kx, kz, , amplitude] = wave;
    const samples =
      (2 * Math.PI) / Math.max(Math.abs(kx) * cellX, Math.abs(kz) * cellZ);
    // Fade wavelengths the current grid cannot resolve instead of aliasing
    // tiny decorative waves that the hull would never be able to feel.
    const resolved = Math.max(0, Math.min(1, (samples - 3) / 3));
    const mode = wind.modes[index];
    for (let z = 0; z < size; z += 1) {
      for (let x = 0; x < columns; x += 1) {
        const i = z * columns + x;
        const phase =
          kx * (x * cellX - spanX / 2) +
          kz * (z * cellZ - spanZ / 2 + centerZ) +
          index * WAVE_PHASE;
        const weight = wet[i] * amplitude * resolved;
        mode.sine[i] = Math.sin(phase) * weight;
        mode.cosine[i] = Math.cos(phase) * weight;
      }
    }
  }
  wind.current.fill(0);
  wind.previous.fill(0);
  wind.next.fill(0);
  wind.strength = 0;
}

/** Spatial phases are cached; each step needs only two trig calls per mode. */
export function sampleWind(
  wind: Wind,
  output: Float32Array,
  time: number,
  strength: number
): void {
  output.fill(0);
  if (strength === 0) {
    return;
  }
  for (const mode of wind.modes) {
    const c = Math.cos(mode.frequency * time) * strength;
    const s = Math.sin(mode.frequency * time) * strength;
    for (let i = 0; i < output.length; i += 1) {
      output[i] += mode.sine[i] * c - mode.cosine[i] * s;
    }
  }
}
