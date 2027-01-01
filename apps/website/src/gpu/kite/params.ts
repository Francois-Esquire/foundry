export interface KiteSettings {
  baseColor: string;
  cloudOpacity: number;
  fov: number;
  ink: number;
  pitch: number;
  wind: number;
  yaw: number;
}

export const DEFAULT_KITE_SETTINGS: KiteSettings = {
  baseColor: "#f4f1ea",
  cloudOpacity: 0.3,
  fov: 0.88,
  ink: 1,
  pitch: 1.18,
  wind: 1,
  yaw: -0.04,
};
