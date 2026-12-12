import type { ProviderPlugin } from "~/lib/providers/plugins";
import { antigravity } from "~/providers/antigravity";
import { claudeCode } from "~/providers/claude-code";
import { codex } from "~/providers/codex";
import { pi } from "~/providers/pi";

export const DEFAULT_PROVIDERS: readonly ProviderPlugin[] = [
  claudeCode,
  codex,
  pi,
  antigravity,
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
