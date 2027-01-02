import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { providerStoreAt } from "~/storage/providers";
import { fakeAntigravity } from "./antigravity";
import { fakeClaude } from "./claude";
import { fakeCodex } from "./codex";
import { fakeHermes } from "./hermes";
import { fakeOpencode } from "./opencode";

const TEST_PROVIDERS = [
  "claude-code",
  "codex",
  "pi",
  "antigravity",
  "hermes",
  "opencode",
] as const;

export const PROVIDERS_TEMPLATE_ENV = "MARBLES_TEST_PROVIDER_SETTINGS";

export async function makeProvidersTemplate(
  dir: string,
  ids: readonly string[] = TEST_PROVIDERS
): Promise<string> {
  const file = join(dir, "provider-settings.json");
  const bins = new Map<string, string>();
  if (ids.includes("antigravity")) {
    bins.set("antigravity", fakeAntigravity(dir));
  }
  if (ids.includes("claude-code")) {
    bins.set("claude-code", fakeClaude(dir));
  }
  if (ids.includes("codex")) {
    bins.set("codex", fakeCodex(dir));
  }
  if (ids.includes("hermes")) {
    bins.set("hermes", fakeHermes(dir));
  }
  if (ids.includes("opencode")) {
    bins.set("opencode", fakeOpencode(dir));
  }
  await providerStoreAt(dir).update(undefined, () => ({
    machine: {
      providers: ids.map((id) => {
        const binPath = bins.get(id);
        return {
          enabled: true,
          id,
          plugin: id,
          ...(binPath ? { settings: { binPath } } : {}),
        };
      }),
      version: 1,
    },
  }));
  return file;
}

export function configureProviders(
  state: string,
  template = process.env[PROVIDERS_TEMPLATE_ENV]
): void {
  if (template === undefined || !existsSync(template)) {
    throw new Error("configureProviders runs inside the suite's setup only");
  }
  mkdirSync(state, { recursive: true });
  copyFileSync(template, join(state, "provider-settings.json"));
}
