import { Models, type Provider } from "@foundry/models";
import { defineProvider, quantities, window } from "@foundry/usage/provider";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { budget, isBudgetDeclaration } from "~/authoring/budget";
import { Catalog } from "~/authoring/catalog";
import { defineConfig } from "~/authoring/config";
import { dispose, setHost } from "~/authoring/runtime";
import { usage } from "~/authoring/usage";
import { createEngine } from "~/create";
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

function stubModelProvider(id: string): Provider {
  return {
    available: true,
    id,
    languageModel: () => {
      throw new Error("no turn runs here");
    },
    models: [{ id: "m", kind: "text", modelId: "m" }],
  };
}

function stubPlugin(options: {
  readonly billingProviderId?: string;
  readonly id: string;
  readonly tokens?: number;
}): ProviderPlugin<Record<string, never>> {
  const usageProvider =
    options.billingProviderId === undefined
      ? undefined
      : defineProvider({
          credential: () => ({}),
          history:
            options.tokens === undefined
              ? undefined
              : async (_cred, since) => ({
                  bySession: [],
                  since,
                  total: quantities({ inputTokens: options.tokens ?? 0 }),
                }),
          id: options.billingProviderId,
          limits: async () => ({
            identity: { id: `${options.billingProviderId}-sub`, plan: "max" },
            limits: [window.weekly({ usedPercent: 35 })],
          }),
        });
  return {
    catalog: () => [{ id: "m", kind: "text", modelId: "m" }],
    create: ({ id }) => ({
      provider: stubModelProvider(id),
      ...(usageProvider ? { usage: usageProvider({ name: id }) } : {}),
    }),
    id: options.id,
    label: options.id,
    settings: z.object({}),
  };
}

describe("Marbles budget primitive and provider auto-binding", () => {
  it("sweeps defineConfig + exported budgets, env-backed LiteLLM endpoint, auto-binding by plugin/id/wildcard, and coalesced queries", async () => {
    let litellmCalls = 0;
    let authHeader: string | null = null;
    let customHeader: string | null = null;
    const resetsAt = new Date(Date.now() + 86_400_000 * 10);

    const litellmBudget = budget("litellm", {
      endpoint: {
        apiKey: "LITELLM_API_KEY",
        fetch: async (_url, init) => {
          litellmCalls += 1;
          const headers = new Headers(init?.headers);
          authHeader = headers.get("authorization");
          customHeader = headers.get("x-tenant");
          await new Promise((resolve) => setTimeout(resolve, 15));
          return jsonResponse({
            info: {
              budget_duration: "30d",
              budget_reset_at: resetsAt.toISOString(),
              key_alias: "corp-gateway",
              max_budget: 1000,
              spend: 125.5,
            },
          });
        },
        headers: ({ env }) => ({ "x-tenant": env.CORP_TENANT ?? "none" }),
        url: "https://litellm.corp.internal/key/info",
      },
      providers: ["claude-code", "codex", "gateway"],
    });

    const fallbackBudget = budget("catchall", {
      cap: 50,
      label: "Fallback Pool",
      providers: "*",
      read: () => ({ spent: 10 }),
    });

    expect(
      isBudgetDeclaration(litellmBudget),
      "tagged budget declaration"
    ).toBe(true);

    const catalog = Catalog.collect({
      exports: {
        default: defineConfig({ budgets: [litellmBudget] }),
        fallbackBudget,
      },
      file: "/workspace/marbles.config.ts",
    });

    expect(
      [...catalog.budgets.keys()],
      "collected config + exported budgets"
    ).toEqual(["litellm", "catchall"]);

    const store = new MemoryProviderStore();
    const plugins = [
      stubPlugin({
        billingProviderId: "anthropic",
        id: "claude-code",
        tokens: 8500,
      }),
      stubPlugin({ billingProviderId: "openai", id: "codex" }),
      stubPlugin({ id: "gateway" }),
      stubPlugin({ billingProviderId: "cursor", id: "cursor" }),
    ];

    const engine = createEngine({
      catalog,
      environment: {
        CORP_TENANT: "platform-eng",
        LITELLM_API_KEY: "sk-litellm-live",
      },
      plugins,
      print: () => undefined,
      root: "/workspace",
      stores: { providers: store },
      workspaceId: "ws-enterprise",
    });
    engines.push(engine);
    setHost(engine);

    const { providers } = engine;
    expect(providers, "engine exposes providers configuration").toBeDefined();
    if (!providers) {
      return;
    }

    await providers.initialize([
      { enabled: true, id: "claude-work", plugin: "claude-code" },
      { enabled: true, id: "codex", plugin: "codex" },
      { enabled: true, id: "gateway", plugin: "gateway" },
      { enabled: true, id: "cursor", plugin: "cursor" },
    ]);

    const snapshots = await usage.query();
    expect(
      litellmCalls,
      "all litellm-bound accounts coalesce into 1 HTTP request"
    ).toBe(1);
    expect(authHeader, "resolved apiKey from workspace env").toBe(
      "Bearer sk-litellm-live"
    );
    expect(customHeader, "resolved headers callback with workspace env").toBe(
      "platform-eng"
    );

    const byName = new Map(snapshots.map((s) => [s.name, s]));
    expect(byName.get("litellm"), "dedicated litellm budget").toMatchObject({
      billing: "metered",
      identity: { id: "corp-gateway", plan: "30d" },
      spendCap: {
        cap: { amount: 1000, unit: "usd" },
        headroom: { remaining: 874.5, unit: "usd" },
        used: { amount: 125.5, unit: "usd" },
      },
    });
    expect(
      byName.get("claude-work"),
      "aliased claude-work bound by plugin id keeps provider, window, identity & local history while adding shared spendCap"
    ).toMatchObject({
      billing: "allowance",
      consumption: { total: { inputTokens: 8500 } },
      identity: { id: "anthropic-sub", plan: "max" },
      provider: "anthropic",
      spendCap: {
        cap: { amount: 1000, unit: "usd" },
        used: { amount: 125.5, unit: "usd" },
      },
      weekly: { usedPercent: 35 },
    });
    expect(
      byName.get("gateway"),
      "provider with no native usage still gets bound to shared budget"
    ).toMatchObject({
      billing: "metered",
      identity: { id: "corp-gateway", plan: "30d" },
      spendCap: {
        cap: { amount: 1000, unit: "usd" },
        used: { amount: 125.5, unit: "usd" },
      },
    });
    expect(
      byName.get("cursor"),
      "cursor falls through to wildcard catchall budget while keeping its window"
    ).toMatchObject({
      identity: { id: "cursor-sub", plan: "max" },
      provider: "cursor",
      spendCap: {
        cap: { amount: 50, unit: "usd" },
        used: { amount: 10, unit: "usd" },
      },
      weekly: { usedPercent: 35 },
    });

    await expect(
      usage.budget("claude-work"),
      "usage.budget works directly on bound harness"
    ).resolves.toMatchObject({
      cap: 1000,
      remaining: 874.5,
      spent: 125.5,
    });

    // Disabling a bound provider removes it while keeping the dedicated budget account.
    await providers.disable("codex");
    expect(usage.has("codex"), "disabled provider removed").toBe(false);
    expect(usage.has("litellm"), "dedicated budget preserved").toBe(true);
  });

  it("validates declarations, rejects ambiguous bindings and name collisions, and supports standalone usage.add", async () => {
    expect(() => budget("", { read: () => undefined })).toThrow(
      "non-empty string"
    );
    expect(() =>
      budget("bad-env", {
        endpoint: { apiKey: "not-an-env-var", url: "https://example.com" },
      })
    ).toThrow("environment variable name");

    // Duplicate budget names in catalog.
    expect(() =>
      Catalog.collect({
        exports: {
          a: budget("shared", { cap: 100, read: () => ({ spent: 1 }) }),
          b: budget("shared", { cap: 200, read: () => ({ spent: 2 }) }),
        },
        file: "/workspace/marbles.config.ts",
      })
    ).toThrow('budget "shared" already declared');

    // Ambiguous tie between two budgets matching the same provider leaves store & models untouched.
    const tiedModels = new Models();
    const tiedStore = new MemoryProviderStore();
    const budgetA = budget("budget-a", {
      cap: 100,
      providers: ["codex"],
      read: () => ({ spent: 10 }),
    });
    const budgetB = budget("budget-b", {
      cap: 200,
      providers: ["codex"],
      read: () => ({ spent: 20 }),
    });
    const tied = new ProviderConfiguration({
      budgets: [
        { account: budgetA.materialize({}), providers: budgetA.providers },
        { account: budgetB.materialize({}), providers: budgetB.providers },
      ],
      environment: {},
      models: tiedModels,
      plugins: [stubPlugin({ billingProviderId: "openai", id: "codex" })],
      store: tiedStore,
    });
    await expect(
      tied.initialize([{ enabled: true, id: "codex", plugin: "codex" }]),
      "ambiguous budget tie rejected"
    ).rejects.toThrow("matches multiple budgets");
    expect(
      (await tiedStore.read()).machine,
      "ambiguous tie does not persist provider"
    ).toBe(undefined);
    expect(
      tiedModels.providers,
      "ambiguous tie does not mutate models"
    ).toEqual([]);

    // Name collision between a budget and a provider leaves store & models untouched.
    const collidingModels = new Models();
    const collidingStore = new MemoryProviderStore();
    const collidingBudget = budget("codex", {
      cap: 100,
      read: () => ({ spent: 10 }),
    });
    const colliding = new ProviderConfiguration({
      budgets: [
        {
          account: collidingBudget.materialize({}),
          providers: collidingBudget.providers,
        },
      ],
      environment: {},
      models: collidingModels,
      plugins: [stubPlugin({ billingProviderId: "openai", id: "codex" })],
      store: collidingStore,
    });
    await expect(
      colliding.initialize([{ enabled: true, id: "codex", plugin: "codex" }]),
      "budget/provider name collision rejected"
    ).rejects.toThrow("has the same name as provider");
    expect(
      (await collidingStore.read()).machine,
      "name collision does not persist provider"
    ).toBe(undefined);
    expect(
      collidingModels.providers,
      "name collision does not mutate models"
    ).toEqual([]);

    // Standalone usage.add(budget(...)) with apiKey resolves from process.env cleanly.
    const envVar = "MARBLES_TEST_STANDALONE_BUDGET_KEY";
    const priorEnv = process.env[envVar];
    process.env[envVar] = "sk-standalone-live";
    let standaloneAuth: string | null = null;
    try {
      const standalone = budget("standalone-gateway", {
        endpoint: {
          apiKey: envVar,
          fetch: async (_url, init) => {
            standaloneAuth = new Headers(init?.headers).get("authorization");
            return jsonResponse({ max_budget: 75, spend: 25 });
          },
          url: "https://litellm.internal/key/info",
        },
      });
      const engine = testEngine({ print: () => undefined });
      engines.push(engine);
      setHost(engine);
      usage.add(standalone);
      await expect(
        usage.budget("standalone-gateway"),
        "standalone budget via usage.add"
      ).resolves.toMatchObject({
        cap: 75,
        remaining: 50,
        spent: 25,
      });
      expect(
        standaloneAuth,
        "resolved standalone apiKey from process.env"
      ).toBe("Bearer sk-standalone-live");
    } finally {
      if (priorEnv === undefined) {
        delete process.env[envVar];
      } else {
        process.env[envVar] = priorEnv;
      }
    }
  });
});
