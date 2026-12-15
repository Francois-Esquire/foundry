// biome-ignore lint/performance/noBarrelFile: Preserves the existing CLI settings import seam while moving persistence to src/state/settings.ts.
export {
  DEFAULT_SETTINGS,
  isUsageAccessAllowed,
  isUsageAccessEnabled,
  loadSettings,
  saveSettings,
  settingsPath,
} from "~/state/settings";
