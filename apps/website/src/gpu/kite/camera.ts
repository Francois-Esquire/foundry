export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface CameraBasis {
  forward: Vec3;
  right: Vec3;
  up: Vec3;
}

export interface FisheyeCamera {
  fov: number;
  pitch: number;
  targetPitch: number;
  targetYaw: number;
  yaw: number;
}

const MIN_PITCH = 0.15;
const MAX_PITCH = 1.38;

export function createCamera(
  yaw: number,
  pitch: number,
  fov: number
): FisheyeCamera {
  const clampedPitch = clampPitch(pitch);
  return {
    fov,
    pitch: clampedPitch,
    targetPitch: clampedPitch,
    targetYaw: yaw,
    yaw,
  };
}

export function clampPitch(pitch: number): number {
  return Math.max(MIN_PITCH, Math.min(MAX_PITCH, pitch));
}

export function rotateCamera(
  camera: FisheyeCamera,
  deltaYaw: number,
  deltaPitch: number
): void {
  camera.targetYaw += deltaYaw;
  camera.targetPitch = clampPitch(camera.targetPitch + deltaPitch);
}

export function resetCamera(
  camera: FisheyeCamera,
  yaw: number,
  pitch: number
): void {
  camera.targetYaw = yaw;
  camera.targetPitch = clampPitch(pitch);
}

export function advanceCamera(camera: FisheyeCamera, dt: number): void {
  const response = 1 - Math.exp(-Math.min(dt, 0.1) * 12);
  camera.yaw += (camera.targetYaw - camera.yaw) * response;
  camera.pitch += (camera.targetPitch - camera.pitch) * response;
}

export function cameraBasis(camera: FisheyeCamera): CameraBasis {
  const cy = Math.cos(camera.yaw);
  const sy = Math.sin(camera.yaw);
  const cp = Math.cos(camera.pitch);
  const sp = Math.sin(camera.pitch);

  return {
    forward: { x: sy * cp, y: sp, z: -cy * cp },
    right: { x: cy, y: 0, z: sy },
    up: { x: -sy * sp, y: cp, z: cy * sp },
  };
}
