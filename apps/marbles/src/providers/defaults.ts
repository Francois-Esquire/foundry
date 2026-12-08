import { which } from "~/host/which";
import type { ProviderPlugin } from "~/lib/providers/plugins";
import { claudeCode } from "~/providers/claude-code";
import { codex } from "~/providers/codex";
import { providerInstalled } from "~/providers/installed";
import { pi } from "~/providers/pi";

export const DEFAULT_PROVIDERS: readonly ProviderPlugin[] = [
  claudeCode,
  codex,
  pi,
];

const CLI_REQUIREMENTS: Readonly<
  Record<string, { readonly bin: string; readonly packageName: string }>
> = {
  "claude-code": {
    bin: "claude",
    packageName: "ai-sdk-provider-claude-code",
  },
  codex: {
    bin: "codex",
    packageName: "ai-sdk-provider-codex-cli",
  },
  pi: {
    bin: "pi",
    packageName: "ai-sdk-provider-pi",
  },
};

export function unavailableReason(
  plugin: ProviderPlugin,
  env: Readonly<Record<string, string>>
): string {
  const requirement = CLI_REQUIREMENTS[plugin.id];
  if (requirement !== undefined) {
    const missing: string[] = [];
    if (!providerInstalled(requirement.packageName)) {
      missing.push(`${requirement.packageName} not installed`);
    }
    if (which(requirement.bin, env.PATH || "") === null) {
      missing.push(`${requirement.bin} not on PATH`);
    }
    if (missing.length > 0) {
      return missing.join("; ");
    }
  }
  if (plugin.id === "vercel" && !Object.hasOwn(env, "AI_GATEWAY_API_KEY")) {
    return "AI_GATEWAY_API_KEY not set";
  }
  return plugin.detect === undefined
    ? "requires manual configuration"
    : "not detected";
}
