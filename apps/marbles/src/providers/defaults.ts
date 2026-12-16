import type { ProviderPlugin } from "~/lib/providers/plugins";
import { antigravity } from "~/providers/antigravity";
import { claudeCode } from "~/providers/claude-code";
import { codex } from "~/providers/codex";
import { cursor } from "~/providers/cursor";
import { hermes } from "~/providers/hermes";
import { opencode } from "~/providers/opencode";
import { pi } from "~/providers/pi";

export const DEFAULT_PROVIDERS: readonly ProviderPlugin[] = [
  claudeCode,
  codex,
  pi,
  antigravity,
  hermes,
  cursor,
  opencode,
];

export function unavailableReason(
  plugin: ProviderPlugin,
  env: Readonly<Record<string, string>>
): string {
  return (
    plugin.diagnose?.({ env }) ??
    (plugin.detect === undefined
      ? "requires manual configuration"
      : "not detected")
  );
}
