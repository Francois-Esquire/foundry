export type WaterMode = "Circular pond" | "Full canvas";

export interface PondSettings {
  /** sRGB hex matching the surrounding warm paper background. */
  baseColor: string;
  damping: number;
  debugBounds: boolean;
  edgeFade: number;
  ink: number;
  innerRadius: number;
  pigmentSpread: number;
  reflectionOpacity: number;
  reflectionSoftness: number;
  ripples: number;
  speed: number;
  steering: number;
  wakeStrength: number;
  waterline: number;
  waterMode: WaterMode;
  waveContrast: number;
  waveOpacity: number;
  waveSoftness: number;
}

export const DEFAULT_POND_SETTINGS: PondSettings = {
  baseColor: "#f4f1ea",
  damping: 1,
  debugBounds: false,
  edgeFade: 1.15,
  ink: 1,
  innerRadius: 2.65,
  pigmentSpread: 1,
  reflectionOpacity: 0.12,
  reflectionSoftness: 1,
  ripples: 0.85,
  speed: 0.65,
  steering: 1.6,
  wakeStrength: 1,
  waterline: 0.65,
  waterMode: "Circular pond",
  waveContrast: 1.25,
  waveOpacity: 0.55,
  waveSoftness: 0.65,
};
