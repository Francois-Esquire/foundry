export interface KiteSettings {
  /** sRGB hex matching the surrounding warm paper background. */
  baseColor: string;
  /** Opacity of the faint watercolor cloud wisps. */
  cloudOpacity: number;
  /** Fisheye field-of-view scale (higher = wider fisheye curvature). */
  fov: number;
  /** Ink stroke weight multiplier. */
  ink: number;
  /** Initial camera pitch in radians (positive looks upward into the sky). */
  pitch: number;
  /** Gentle ambient wind strength. */
  wind: number;
  /** Initial camera yaw in radians (positive turns right, negative turns left). */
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
