// biome-ignore lint/performance/noBarrelFile: Preserves the existing CLI settings import seam while moving persistence to src/storage/settings.ts.
export {
  DEFAULT_SETTINGS,
  isUsageAccessAllowed,
  isUsageAccessEnabled,
  loadSettings,
  saveSettings,
} from "~/storage/settings";
