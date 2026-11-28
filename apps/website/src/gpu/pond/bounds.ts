import type { PondSettings } from "./params";

export const POND_RADIUS = 3.8;
export const SAILING_RADIUS = 2.65;
export const WATER_PROJECTION = 0.6;
export const WATER_OFFSET = 0.35;
const TURN_BUFFER = 0.65;

export function pondRadius(angle: number): number {
  return (
    POND_RADIUS + 0.07 * Math.sin(angle * 5) + 0.045 * Math.sin(angle * 9 + 1)
  );
}

export function viewHeight(aspect: number): number {
  return Math.max(6.4, 8.2 / aspect);
}

export function createBounds(
  settings: Pick<PondSettings, "waterMode" | "innerRadius"> = {
    innerRadius: SAILING_RADIUS,
    waterMode: "Circular pond",
  },
  aspect = 1.5
) {
  const height = viewHeight(aspect);
  const halfWidth = (height * aspect) / 2;
  return {
    aspect,
    fullCanvas: settings.waterMode === "Full canvas",
    height,
    maxX: halfWidth - 0.8 - TURN_BUFFER,
    maxZ: (height / 2 - 0.7 - WATER_OFFSET) / WATER_PROJECTION - TURN_BUFFER,
    // Reserve room for the whole projected boat, including the mast, then
    // inset destinations again so a reversal can use the turning buffer.
    minX: -halfWidth + 0.8 + TURN_BUFFER,
    minZ: (-height / 2 + 1.75 - WATER_OFFSET) / WATER_PROJECTION + TURN_BUFFER,
    radius: settings.innerRadius,
  };
}

export type NavigationBounds = ReturnType<typeof createBounds>;
export const DEFAULT_BOUNDS = createBounds();

export function clampDestination(
  x: number,
  z: number,
  bounds: NavigationBounds
): [number, number] {
  if (bounds.fullCanvas) {
    return [
      Math.max(bounds.minX, Math.min(bounds.maxX, x)),
      Math.max(bounds.minZ, Math.min(bounds.maxZ, z)),
    ];
  }
  const scale = Math.min(1, bounds.radius / Math.max(0.001, Math.hypot(x, z)));
  return [x * scale, z * scale];
}

export function boundaryAvoidance(
  x: number,
  z: number,
  bounds: NavigationBounds
): [number, number] {
  if (bounds.fullCanvas) {
    return [
      (Math.max(0, x - bounds.maxX) - Math.max(0, bounds.minX - x)) / 0.2,
      (Math.max(0, z - bounds.maxZ) - Math.max(0, bounds.minZ - z)) / 0.2,
    ];
  }
  const radius = Math.hypot(x, z);
  const strength =
    Math.max(0, (radius - bounds.radius) / 0.2) / Math.max(radius, 0.01);
  return [x * strength, z * strength];
}

export function boundaryUniforms(bounds: NavigationBounds, debug: boolean) {
  return {
    limits: [bounds.minX, bounds.maxX, bounds.minZ, bounds.maxZ],
    water: [
      POND_RADIUS,
      bounds.fullCanvas ? 1 : 0,
      debug ? 1 : 0,
      bounds.radius,
    ],
  };
}
