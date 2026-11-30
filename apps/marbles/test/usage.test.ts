import { Models, type Provider } from "@foundry/models";
import { Dialect, notation } from "@foundry/prompts";
import { billingAccount, createUsage } from "@foundry/usage";
import { defineProvider, window } from "@foundry/usage/provider";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { step } from "~/authoring/builder";
import { dispose, setHost } from "~/authoring/runtime";
import { usage } from "~/authoring/usage";
import type { Engine } from "~/lib/engine";
import { ProviderConfiguration } from "~/lib/providers";
import type { ProviderPlugin } from "~/lib/providers/plugins";
import { MemoryProviderStore } from "~/lib/providers/store";
import { testEngine } from "./helpers/engine";

const engines: Engine[] = [];

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
  await dispose();
});

function stubProvider(id: string): Provider {
  return {
    available: true,
    id,
    languageModel: () => {
      throw new Error("no turn runs here");
    },
    models: [{ id: "m", kind: "text", modelId: "m" }],
  };
}

function bundledPlugin(options: {
  readonly billingProviderId: string;
  readonly dialect?: Dialect;
  readonly id: string;
  readonly identityFor?: (env: Readonly<Record<string, string>>) => string;
  readonly usedPercent?: (id: string) => number;
}): ProviderPlugin<{ readonly label?: string }> {
  const usageProvider = defineProvider({
    credential: (input: { readonly env: Readonly<Record<string, string>> }) =>
      input.env,
    id: options.billingProviderId,
    limits: async (env) => ({
      identity: {
        id: options.identityFor?.(env) ?? `${options.billingProviderId}-acct`,
        plan: "max",
      },
      limits: [
        window.weekly({
          usedPercent: options.usedPercent?.(env.ACCOUNT ?? "default") ?? 25,
        }),
      ],
    }),
  });
  return {
    catalog: () => [{ id: "m", kind: "text", modelId: "m" }],
    create: ({ env, id }) => ({
      ...(options.dialect ? { dialect: options.dialect } : {}),
      provider: stubProvider(id),
      usage: usageProvider({ env, name: id }),
    }),
    id: options.id,
    label: options.id,
    settings: z.object({ label: z.string().optional() }),
  };
}

describe("engine-scoped usage and provider bundle reconciliation", () => {
  it("persists unhosted usage accounts across calls and rejects conflicting engine usage instances", async () => {
    await expect(usage.query("missing")).rejects.toThrow("No usage account");
    const custom = defineProvider({
      credential: () => ({}),
      id: "unhosted-provider",
      limits: async () => ({
        limits: [window.weekly({ usedPercent: 15 })],
      }),
    });
    usage.add(custom({ name: "unhosted-account" }));
    expect(usage.has("unhosted-account")).toBe(true);
    expect(usage.list().map((account) => account.name)).toContain(
      "unhosted-account"
    );
    await expect(usage.query("unhosted-account")).resolves.toMatchObject({
      name: "unhosted-account",
      provider: "unhosted-provider",
    });

    const models = new Models();
    const providers = new ProviderConfiguration({
      environment: {},
      models,
      plugins: [],
      store: new MemoryProviderStore(),
    });
    expect(() =>
      testEngine({
        models,
        providers,
        providerUsage: createUsage(),
      })
    ).toThrow("Engine received both providers and a separate providerUsage");
  });

  it("isolates usage per engine with no global bleed between engines", async () => {
    const provider = defineProvider({
      credential: ({ pct }: { readonly pct: number }) => pct,
      id: "anthropic",
      limits: async (pct) => ({
        identity: { id: `acct-${pct}`, plan: "max" },
        limits: [window.weekly({ usedPercent: pct })],
      }),
    });

    const usageA = createUsage();
    usageA.add(provider({ name: "claude-code", pct: 20 }));
    const engineA = testEngine({
      print: () => undefined,
      providerUsage: usageA,
      workspaceId: "ws-a",
    });

    const usageB = createUsage();
    usageB.add(provider({ name: "claude-work", pct: 80 }));
    const engineB = testEngine({
      print: () => undefined,
      providerUsage: usageB,
      workspaceId: "ws-b",
    });
    engines.push(engineA, engineB);

    const readNames = step("read-names").do(async () => {
      const snapshots = await usage.query();
      return snapshots.map((s) => [s.name, s.weekly?.usedPercent]);
    });
    engineA.define(readNames);
    engineB.define(readNames);
    await Promise.all([engineA.start(), engineB.start()]);

    await expect(engineA.run("read-names", {})).resolves.toEqual([
      ["claude-code", 20],
    ]);
    await expect(engineB.run("read-names", {})).resolves.toEqual([
      ["claude-work", 80],
    ]);
  });

  it("reconciles aliased provider instances by instance id while preserving billing provider and shared identity", async () => {
    const sharedBillingIdentity = "shared-anthropic-org";
    const claudeBundle = bundledPlugin({
      billingProviderId: "anthropic",
      id: "claude-code",
      identityFor: () => sharedBillingIdentity,
    });
    const codexBundle = bundledPlugin({
      billingProviderId: "openai",
      id: "codex",
      identityFor: () => "openai-org",
    });

    const models = new Models();
    const store = new MemoryProviderStore();
    const config = new ProviderConfiguration({
      environment: {},
      models,
      plugins: [claudeBundle, codexBundle],
      store,
    });
    await config.initialize([
      { enabled: true, id: "claude-code", plugin: "claude-code" },
      { enabled: true, id: "claude-work", plugin: "claude-code" },
      { enabled: true, id: "codex", plugin: "codex" },
    ]);

    const engine = testEngine({
      models,
      print: () => undefined,
      providers: config,
      workspaceId: "ws-aliased",
    });
    engines.push(engine);
    setHost(engine);

    const work = await usage.query("claude-work");
    expect(work).toMatchObject({
      identity: { id: sharedBillingIdentity, plan: "max" },
      name: "claude-work",
      provider: "anthropic",
    });

    const anthropicSnapshots = await usage.query({ provider: "anthropic" });
    expect(anthropicSnapshots.map((s) => s.name)).toEqual([
      "claude-code",
      "claude-work",
    ]);
    expect(new Set(anthropicSnapshots.map((s) => s.identity?.id))).toEqual(
      new Set([sharedBillingIdentity])
    );

    usage.add(
      billingAccount({
        billing: {
          cap: 500,
          readSpend: () => ({
            resetsAt: new Date(Date.now() + 86_400_000),
            spent: 100,
            startsAt: new Date(Date.now() - 86_400_000),
          }),
        },
        name: "shared-budget",
      })
    );
    await config.disable("claude-work");

    expect(usage.has("claude-work")).toBe(false);
    expect(usage.has("claude-code")).toBe(true);
    expect(usage.has("shared-budget")).toBe(true);
    await expect(usage.budget("shared-budget")).resolves.toMatchObject({
      cap: 500,
      remaining: 400,
      spent: 100,
    });
  });

  it("exposes custom dialect and usage account from a custom ProviderPlugin", async () => {
    const customDialect = new Dialect({
      id: "acme-cli",
      label: "Acme CLI",
      notations: [
        notation.invocation({ id: "acme/skill", kind: "skill", sigil: "#" }),
      ],
    });
    const acme = bundledPlugin({
      billingProviderId: "acme",
      dialect: customDialect,
      id: "acme",
    });

    const models = new Models();
    const config = new ProviderConfiguration({
      environment: {},
      models,
      plugins: [acme],
      store: new MemoryProviderStore(),
    });
    await config.initialize([{ enabled: true, id: "acme", plugin: "acme" }]);

    expect(config.dialectOf("acme")).toBe(customDialect);
    expect(config.usage.has("acme")).toBe(true);
    await expect(config.usage.query("acme")).resolves.toMatchObject({
      name: "acme",
      provider: "acme",
    });
  });
});
