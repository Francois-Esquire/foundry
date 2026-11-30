import type { PondSettings } from "./params";

/** Shared by live rendering and captures. The color control supplies sRGB hex. */
export function paintingUniforms(settings: PondSettings) {
  const channel = (start: number) =>
    Number.parseInt(settings.baseColor.slice(start, start + 2), 16) / 255;
  return {
    brush: [
      settings.waveContrast,
      settings.edgeFade,
      settings.waveOpacity,
      settings.waveSoftness,
    ],
    paper: [channel(1), channel(3), channel(5), 1],
    pigmentSpread: settings.pigmentSpread,
    reflection: [
      settings.reflectionOpacity,
      settings.reflectionSoftness,
      settings.waterline,
      0,
    ],
  };
}
