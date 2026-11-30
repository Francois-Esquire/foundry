import { describe, expect, it } from "vitest";
import {
  isThemeAppearance,
  isThemeMode,
  THEME_APPEARANCES,
  THEME_MODES,
} from "~/shared/theme";

describe("theme validators", () => {
  it("accepts only declared theme modes", () => {
    for (const mode of THEME_MODES) {
      expect(isThemeMode(mode), mode).toBe(true);
    }
    for (const invalid of ["system", "sepia", "", null, undefined, 0]) {
      expect(isThemeMode(invalid), String(invalid)).toBe(false);
    }
  });

  it("accepts only declared theme appearances", () => {
    for (const appearance of THEME_APPEARANCES) {
      expect(isThemeAppearance(appearance), appearance).toBe(true);
    }
    for (const invalid of ["auto", "system", "", null, undefined, 1]) {
      expect(isThemeAppearance(invalid), String(invalid)).toBe(false);
    }
  });
});
