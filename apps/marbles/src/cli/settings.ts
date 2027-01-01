// biome-ignore lint/performance/noBarrelFile: Preserves the existing CLI settings import seam while moving persistence to src/storage/settings.ts.
export {
  DEFAULT_SETTINGS,
  isUsageAccessAllowed,
  isUsageAccessEnabled,
  loadSettings,
  saveSettings,
  settingsPath,
} from "~/storage/settings";
