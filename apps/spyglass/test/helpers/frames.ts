import type { FrameReadings, SpyglassFrame } from "../../src/web/data/types";
import { prepareVisualization } from "../../src/web/layout/islands-layout/prepare";

const noReadings: FrameReadings = {
  domains: { declared: [], placements: {} },
  nesting: { folders: [], pathRegions: [], seams: [] },
  placement: { dominantShare: 0.6, labelled: [], places: {} },
  proximity: { apart: { coChanges: [], files: [] }, close: [], labelled: [] },
};

export function singleFrame(
  territories: readonly string[],
  readings: Partial<FrameReadings> = {},
  generatedAt = "test"
): SpyglassFrame {
  return {
    dataset: { generatedAt, root: "" },
    id: "",
    label: "",
    readings: { ...noReadings, ...readings },
    territories,
    visualization: prepareVisualization({
      modules: [],
      packages: [],
      routes: [],
    }),
  };
}
