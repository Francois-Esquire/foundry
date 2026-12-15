import { join } from "node:path";

import {
  billingAccount,
  type Consumption,
  costFromUsage,
  createUsage,
  meteredAccount,
} from "@foundry/usage";
import {
  createCatalogPricing,
  createModelsDevFeed,
  type ModelCosts,
  modelsDevCatalog,
} from "@foundry/usage/pricing";
import {
  credits,
  defineProvider,
  listPrices,
  type Reading,
  spendCap,
  window,
} from "@foundry/usage/provider";
import { anthropic, createAnthropic } from "@foundry/usage/providers/anthropic";
import { describe, expect, expectTypeOf, it } from "vitest";

import { fakeClaude } from "./helpers/fake-claude";
import { fakeFetch } from "./helpers/fetch";
import { tempHome, writeJsonl } from "./helpers/home";
import { TEST_CATALOG } from "./helpers/setup";

declare module "@foundry/usage" {
  interface ProviderDetails {
    readonly fake?: { readonly tier: string };
  }
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-10-29T12:00:00Z");
const IN_TWO_HOURS = new Date(NOW.getTime() + 2 * HOUR);

const reading = (id: string): Reading => ({
  details: { fake: { tier: "gold" } },
  identity: { id, plan: "max" },
  limits: [window.weekly({ resetsAt: IN_TWO_HOURS, usedPercent: 53 })],
});

const history = (since: Date, session: string): Consumption => ({
  bySession: [{ model: "m", quantities: { outputTokens: 10 }, session }],
  since,
  total: { outputTokens: 10 },
});

interface FakeOptions {
  readonly id?: string;
  readonly limits?: (dir: string) => Promise<Reading> | Reading;
  readonly signedIn?: boolean;
}

const fakeProvider = (options: FakeOptions = {}) => {
  const asked = { history: [] as Date[], limits: [] as string[] };
  const provider = defineProvider({
    credential: ({ dir }: { readonly dir?: string }) => dir ?? "default",
    detect: async () => (options.signedIn === false ? undefined : {}),
    history: async (dir, since) => {
      asked.history.push(since);
      return history(since, dir);
    },
    id: options.id ?? "fake",
    limits: async (dir) => {
      asked.limits.push(dir);
      return (await options.limits?.(dir)) ?? reading(dir);
    },
  });
  return { asked, provider };
};

describe("reading history", () => {
  it("starts at the weekly window, else seven days before the snapshot, or where the caller says", async () => {
    let now = NOW;
    const { asked, provider } = fakeProvider({
      limits: (dir) => {
        now = new Date(NOW.getTime() + HOUR);
        switch (dir) {
          case "model":
            return {
              limits: [
                window.weekly({
                  model: "Fable",
                  resetsAt: IN_TWO_HOURS,
                  usedPercent: 1,
                }),
              ],
            };
          case "no-reset":
            return { limits: [window.weekly({ usedPercent: 1 })] };
          case "broken":
            throw new Error("401 from the provider");
          default:
            return reading(dir);
        }
      },
    });
    const usage = createUsage({ clock: () => now });
    for (const dir of ["weekly", "model", "no-reset", "broken"]) {
      usage.add(provider({ dir, name: dir }));
    }
    const exact = new Date("2026-10-01T00:00:00Z");
    const ask = (name: string, since?: Date | "3d" | "1.5h" | "2w" | "30m") => {
      now = NOW;
      return usage.query(name, since ? { since } : {});
    };

    await ask("weekly");
    const model = await ask("model");
    await ask("no-reset");
    await ask("broken");
    await ask("weekly", exact);
    await ask("weekly", "3d");
    await ask("weekly", "1.5h");
    await ask("weekly", "2w");
    await ask("weekly", "30m");

    const weekBefore = new Date(NOW.getTime() - 7 * DAY);
    expect(asked.history, "history starts").toEqual([
      new Date(IN_TWO_HOURS.getTime() - 7 * DAY),
      weekBefore,
      weekBefore,
      weekBefore,
      exact,
      new Date(NOW.getTime() - 3 * DAY),
      new Date(NOW.getTime() - 1.5 * HOUR),
      new Date(NOW.getTime() - 14 * DAY),
      new Date(NOW.getTime() - 30 * 60_000),
    ]);
    expect(model.weekly, "a model's weekly is not the account's").toBe(
      undefined
    );
    expect(model.limits[0], "but it is listed").toMatchObject({
      model: "Fable",
      span: "weekly",
    });
  });

  it("reads history alongside the limits when since is given, and after them when not", async () => {
    const pending: (() => void)[] = [];
    const { asked, provider } = fakeProvider({
      limits: async (dir) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        pending.push(resolve);
        await promise;
        return reading(dir);
      },
    });
    const usage = createUsage();
    usage.add(provider());
    const settle = () => new Promise((done) => setTimeout(done, 0));

    const given = usage.query("fake", { since: "1d" });
    await settle();
    expect(asked.history, "since given: history already asked").toHaveLength(1);
    pending.shift()?.();
    await given;

    const defaulted = usage.query("fake");
    await settle();
    expect(asked.history, "no since: history waits on limits").toHaveLength(1);
    pending.shift()?.();
    await defaulted;
    expect(asked.history, "then history").toHaveLength(2);
  });

  it("does not wait for prices: history reads unpriced while models.dev hangs, then priced once it loads", async () => {
    const { promise: answered, resolve: answer } =
      Promise.withResolvers<Response>();
    const feed = createModelsDevFeed({ fetch: fakeFetch(() => answered) });
    const home = await tempHome();
    await writeJsonl(
      join(home, ".claude", "projects", "-repo", "s1.jsonl"),
      [
        {
          message: {
            id: "msg_1",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 1_000_000, output_tokens: 0 },
          },
          requestId: "req_1",
          sessionId: "s1",
          timestamp: "2026-10-28T12:00:00Z",
          type: "assistant",
        },
      ],
      new Date()
    );
    const usage = createUsage({ catalog: feed.current });
    usage.add(createAnthropic({ env: {}, home, query: fakeClaude().query })());
    const since = new Date("2026-10-28T00:00:00Z");

    const before = await usage.query("anthropic", { since });
    expect(before.consumption?.total.inputTokens, "read at once").toBe(
      1_000_000
    );
    expect(before.consumption?.charge, "unpriced").toBe(undefined);

    answer(
      Response.json({
        models: { "anthropic/claude-sonnet-4-5": {} },
        providers: {
          anthropic: {
            models: { "claude-sonnet-4-5": { cost: { input: 3, output: 15 } } },
          },
        },
      })
    );
    await feed.loaded;
    const after = await usage.query("anthropic", { since });
    expect(after.consumption?.charge, "priced").toEqual({
      amount: { amount: 3, unit: "usd" },
      basis: "notional",
    });
    feed.dispose();
  });
});

describe("snapshots", () => {
  it("resolve each limit against the snapshot's at, stamped before asking", async () => {
    let now = NOW;
    const { provider } = fakeProvider({
      limits: () => {
        now = new Date(NOW.getTime() + HOUR);
        return {
          limits: [
            window.weekly({ resetsAt: IN_TWO_HOURS, usedPercent: 53 }),
            spendCap({ cap: 200, resetsAt: IN_TWO_HOURS, used: 200 }),
            credits({ expiresAt: IN_TWO_HOURS, remaining: 300 }),
            window.hourly({
              hours: 5,
              resetsAt: new Date(NOW.getTime() - HOUR),
              usedPercent: 1,
            }),
          ],
        };
      },
    });
    const usage = createUsage({ clock: () => now });
    usage.add(provider());
    const snapshot = await usage.query("fake", { history: false });

    expect(snapshot.at, "at").toEqual(NOW);
    expect(snapshot.weekly, "weekly").toMatchObject({
      exhausted: false,
      headroom: { remaining: 47, share: 0.47, unit: "percent" },
      resetsIn: 2 * HOUR,
    });
    expect(snapshot.spendCap, "spent cap").toMatchObject({
      exhausted: true,
      headroom: { remaining: 0, share: 0, unit: "usd" },
      resetsIn: 2 * HOUR,
    });
    expect(snapshot.credits?.headroom, "credits").toEqual({
      remaining: 300,
      unit: "credits",
    });
    expect(snapshot.credits, "an expiry is not a reset").not.toHaveProperty(
      "resetsIn"
    );
    expect(snapshot.hourly?.resetsIn, "a reset past is now").toBe(0);
    expect(
      JSON.parse(JSON.stringify(snapshot)).weekly.headroom,
      "headroom survives JSON"
    ).toEqual(snapshot.weekly?.headroom);
    expect(
      Object.keys(window.weekly({ resetsAt: undefined, usedPercent: 1 })),
      "no undefined fields"
    ).toEqual(["duration", "kind", "span", "usedPercent"]);
    expect(
      Object.keys(spendCap({ cap: 1, resetsAt: undefined, used: 0 })),
      "no undefined spend fields"
    ).toEqual(["cap", "kind", "used"]);
  });

  it("report each read's failure on its own account, never hiding the other read", async () => {
    const { provider } = fakeProvider({
      limits: (dir) => {
        if (dir === "broken") {
          throw new Error("401 from the provider");
        }
        return reading(dir);
      },
    });
    const failing = defineProvider({
      credential: ({ down = false }: { readonly down?: boolean }) => down,
      history: () => Promise.reject(new Error("history is unreadable")),
      id: "failing",
      limits: async (fails) =>
        fails
          ? Promise.reject("timed out")
          : { limits: [], unsupported: "a key has no limits" },
    });
    const usage = createUsage();
    usage.add(provider({ dir: "broken", name: "broken" }));
    usage.add(provider({ dir: "fine", name: "fine" }));
    usage.add(failing());
    usage.add(failing({ down: true, name: "down" }));
    const [broken, fine, unsupported, bothFailed] = await usage.query();

    expect(broken, "limits failed").toMatchObject({
      consumption: { total: { outputTokens: 10 } },
      failed: "401 from the provider",
      limits: [],
    });
    expect(broken, "history fine").not.toHaveProperty("consumptionFailed");
    expect(broken?.identity, "no identity without limits").toBe(undefined);
    expect(fine, "fine").not.toHaveProperty("failed");
    expect(unsupported, "history failed").toMatchObject({
      consumptionFailed: "history is unreadable",
      limits: [],
      unsupported: "a key has no limits",
    });
    expect(unsupported?.consumption, "no consumption").toBe(undefined);
    expect(bothFailed, "both failed, a thrown string").toMatchObject({
      consumptionFailed: "history is unreadable",
      failed: "timed out",
    });
  });

  it("give two accounts on one login a snapshot each", async () => {
    const { promise: bothAsked, resolve: release } =
      Promise.withResolvers<void>();
    const { asked, provider } = fakeProvider({
      limits: async () => {
        if (asked.limits.length === 2) {
          release();
        }
        await bothAsked;
        return reading("same");
      },
    });
    const usage = createUsage();
    usage.add(provider({ dir: "a", name: "a" }));
    usage.add(provider({ dir: "b", name: "b" }));
    const all = await usage.query();
    expect(
      all.map(({ consumption, identity, name }) => [
        name,
        identity?.id,
        consumption?.bySession[0]?.session,
      ]),
      "a snapshot each"
    ).toEqual([
      ["a", "same", "a"],
      ["b", "same", "b"],
    ]);
  });

  it("read no more accounts at once than the concurrency allows", async () => {
    let active = 0;
    let peak = 0;
    const provider = defineProvider({
      credential: () => null,
      id: "bounded",
      limits: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { limits: [] };
      },
    });
    const usage = createUsage({ concurrency: 2 });
    for (const name of ["a", "b", "c", "d", "e"]) {
      usage.add(provider({ name }));
    }
    expect(await usage.query({ history: false }), "all read").toHaveLength(5);
    expect(peak, "at most two at once").toBe(2);
  });

  it("type a provider's details through declaration merging", async () => {
    const { provider } = fakeProvider();
    const usage = createUsage();
    usage.add(provider());
    const { details } = await usage.query("fake");

    expect(details?.fake?.tier, "merged details").toBe("gold");
    expectTypeOf(details?.fake?.tier).toEqualTypeOf<string | undefined>();
    // @ts-expect-error
    expect(details?.unknown, "undeclared details").toBe(undefined);
    // @ts-expect-error
    expect(provider({ home: "x" }).name, "typed options").toBe("fake");
  });
});

describe("accounts and providers", () => {
  it("initialize adds each signed-in default once, even when called twice at once", async () => {
    const usage = createUsage();
    usage.use(fakeProvider().provider);
    usage.use(fakeProvider({ id: "out", signedIn: false }).provider);
    await Promise.all([usage.initialize(), usage.initialize()]);
    expect(
      usage.list().map((account) => account.name),
      "one default"
    ).toEqual(["fake"]);
  });

  it("initialize keeps an account added first, and leaves a name another provider took", async () => {
    const usage = createUsage();
    const fake = fakeProvider();
    const custom = fake.provider({ dir: "custom" });
    usage.add(custom);
    usage.use(fake.provider);
    expect(await usage.initialize(), "the added account").toEqual([custom]);
    await usage.query("fake");
    expect(fake.asked.limits, "reads the added account's login").toEqual([
      "custom",
    ]);

    const borrowed = createUsage();
    const other = fakeProvider({ id: "other" });
    borrowed.use(fakeProvider().provider);
    borrowed.use(other.provider);
    borrowed.add(other.provider({ name: "fake" }));
    expect(
      (await borrowed.initialize()).map(({ name }) => name),
      "only the free default"
    ).toEqual(["other"]);

    const billed = createUsage();
    billed.add(
      billingAccount({
        billing: { cap: 100, readSpend: () => undefined },
        name: "anthropic",
        provider: anthropic,
      })
    );
    billed.use(anthropic);
    expect(await billed.initialize(), "a budget is not a login").toEqual([]);
  });

  it("keep credentials off every account", () => {
    const provider = defineProvider({
      credential: ({ secret }: { readonly secret: string }) => secret,
      id: "cloud",
      limits: async () => ({ limits: [] }),
    });
    const custom = provider({ name: "c", secret: "top-secret" });
    const billed = billingAccount({
      billing: { cap: 100, readSpend: () => undefined },
      name: "billed",
    });
    for (const account of [custom, billed]) {
      expect("credential" in account, account.name).toBe(false);
      expect(JSON.stringify(account), account.name).not.toContain("secret");
    }
  });

  it("read a metered account as metered with no limits", async () => {
    const usage = createUsage();
    usage.add(meteredAccount({ name: "vercel" }));
    const snapshot = await usage.query("vercel");
    expect(snapshot, "metered").toMatchObject({
      billing: "metered",
      limits: [],
      name: "vercel",
    });
    expect(snapshot, "no reason given").not.toHaveProperty("unsupported");
  });
});

describe("budgets", () => {
  it("cap the share at whole when a refund leaves spend below zero", async () => {
    const usage = createUsage({ clock: () => NOW });
    usage.add({
      billing: {
        cap: 100,
        readSpend: () => ({
          resetsAt: new Date(NOW.getTime() + DAY),
          spent: -5,
          startsAt: new Date(NOW.getTime() - DAY),
        }),
      },
      name: "refunded",
    });
    expect(await usage.budget("refunded"), "refund").toMatchObject({
      remaining: 105,
      share: 1,
      spent: -5,
    });
  });

  it("reads a reported spend cap, keeping an overage visible", async () => {
    let used = 180;
    const provider = defineProvider({
      credential: () => null,
      id: "fake",
      limits: async () => ({
        limits: [
          window.weekly({ usedPercent: 20 }),
          spendCap({ cap: 500, resetsAt: IN_TWO_HOURS, used }),
        ],
      }),
    });
    const usage = createUsage({ clock: () => NOW });
    usage.add(provider({ name: "work" }));
    expect(await usage.budget("work"), "under the cap").toEqual({
      asOf: NOW,
      cap: 500,
      currency: "USD",
      remaining: 320,
      resetsAt: IN_TWO_HOURS,
      share: 0.64,
      spent: 180,
    });
    used = 625;
    expect(await usage.budget("work"), "over the cap").toMatchObject({
      remaining: 0,
      share: 0,
      spent: 625,
    });
  });
});

describe("prices", () => {
  const TIERED: ModelCosts = {
    cachedInput: 0.24,
    input: 1.2,
    inputTiers: [
      { costPer1M: 1.2, maxTokens: 50_000, minTokens: 0 },
      { costPer1M: 2.4, maxTokens: 200_000, minTokens: 50_000 },
      { costPer1M: 4.8, minTokens: 200_000 },
    ],
    output: 6,
    outputTiers: [
      { costPer1M: 6, maxTokens: 50_000, minTokens: 0 },
      { costPer1M: 12, maxTokens: 200_000, minTokens: 50_000 },
      { costPer1M: 24, minTokens: 200_000 },
    ],
  };

  it("price uncached input directly and pick the tier by gross input", () => {
    const breakdown = costFromUsage(TIERED, {
      cacheReadTokens: 90_000,
      outputTokens: 1000,
      uncachedInputTokens: 10_000,
    });
    expect(breakdown, "tier two").toEqual({
      cacheRead: expect.closeTo(0.0216, 9),
      cacheWrite: 0,
      input: expect.closeTo(0.024, 9),
      output: expect.closeTo(0.012, 9),
      reasoning: 0,
      total: expect.closeTo(0.0576, 9),
    });
    expect(
      costFromUsage(
        { input: 2, inputTiers: [], output: 10 },
        {
          cacheReadTokens: 100_000,
          cacheWriteTokens: 100_000,
          inputTokens: 1_000_000,
          reasoningTokens: 100_000,
        }
      ),
      "gross input with caches priced at the input rate"
    ).toEqual({
      cacheRead: 0.2,
      cacheWrite: 0.2,
      input: 1.6,
      output: 0,
      reasoning: 1,
      total: expect.closeTo(3, 9),
    });
    expect(
      costFromUsage(
        { input: 2, inputTiers: [{ costPer1M: 9, minTokens: 5 }], output: 10 },
        { inputTokens: 1_000_000 }
      ).input,
      "an open-ended tier"
    ).toBe(9);
    expect(
      costFromUsage(
        {
          input: 2,
          inputTiers: [{ costPer1M: 9, maxTokens: 10, minTokens: 5 }],
          output: 10,
        },
        { inputTokens: 1_000_000 }
      ).input,
      "above every tier, the flat rate"
    ).toBe(2);
    expect(
      costFromUsage(TIERED, { cacheReadTokens: 10, inputTokens: 5 }).input,
      "never negative input"
    ).toBe(0);
  });

  it("list prices reasoning only beyond the output it is part of", () => {
    const price = listPrices("anthropic", TEST_CATALOG);
    expect(
      price("claude-sonnet-4-5", {
        cachedInputTokens: 1e6,
        cacheWriteTokens: 1e6,
        inputTokens: 1e6,
        outputTokens: 1e6,
        reasoningTokens: 1e6,
      }),
      "reasoning within output"
    ).toEqual({
      amount: { amount: expect.closeTo(22.05, 9), unit: "usd" },
      basis: "priced",
    });
    expect(
      price("claude-sonnet-4-5", { outputTokens: 1e6, reasoningTokens: 2e6 }),
      "reasoning beyond output"
    ).toEqual({ amount: { amount: 30, unit: "usd" }, basis: "priced" });
    expect(price("unknown-model", { inputTokens: 100 }), "unknown").toBe(
      undefined
    );
  });

  it("hand out copies of rates and follow a catalog that changes", () => {
    const catalogOf = (input: number) =>
      modelsDevCatalog({
        models: { "anthropic/claude-sonnet-4-5": {} },
        providers: {
          anthropic: {
            models: {
              "claude-sonnet-4-5": {
                cost: { cache_write: 3.75, input, output: 15 },
              },
            },
          },
        },
      });
    let current = catalogOf(3);
    const pricing = createCatalogPricing(() => current);
    const model = { modelId: "claude-sonnet-4-5", vendor: "anthropic" };
    const rates = pricing.rates(model);
    expect(rates, "rates").toEqual({ cacheWrite: 3.75, input: 3, output: 15 });
    if (rates) {
      rates.input = 999;
    }
    expect(pricing.rates(model)?.input, "a copy").toBe(3);
    current = catalogOf(9);
    expect(pricing.rates(model)?.input, "a new catalog").toBe(9);
    expect(
      pricing.rates(
        { modelId: "vendor:claude-sonnet-4-5-latest", vendor: "anthropic" },
        { stripPrefixes: ["vendor:"], stripSuffixes: ["-latest"] }
      )?.input,
      "an alias stripped to its id"
    ).toBe(9);
    expect(
      pricing.price(model, { inputTokens: 1e6 }, { stripPrefixes: ["x"] })
        ?.total,
      "options with a direct match"
    ).toBe(9);
    expect(
      pricing.rates({ modelId: "nobody" }, { stripPrefixes: ["no"] }),
      "a stripped id that matches nothing"
    ).toBe(undefined);
  });

  it("read only first-party, well-formed costs from a models.dev payload", () => {
    const cost = { input: 1, output: 2 };
    const catalog = modelsDevCatalog({
      models: {
        "acme/bad-tier": {},
        "acme/bad-tiers": {},
        "acme/cached-tier": {},
        "acme/good": {},
        "acme/junk": "junk",
        "acme/negative": {},
        "acme/open": { open_weights: true },
        "ghost/model": {},
        lonely: {},
      },
      providers: {
        acme: {
          models: {
            "bad-tier": { cost: { ...cost, tiers: [{ input: 1 }] } },
            "bad-tiers": { cost: { ...cost, tiers: "many" } },
            "cached-tier": {
              cost: {
                ...cost,
                tiers: [
                  {
                    cache_read: 0.5,
                    input: 3,
                    output: 4,
                    tier: { size: 10, type: "context" },
                  },
                ],
              },
            },
            good: { cost: { ...cost, cache_read: 0.1 } },
            negative: { cost: { input: -1, output: 2 } },
            open: { cost },
          },
        },
      },
    });
    expect(catalog, "catalog").toEqual({
      "acme/bad-tier": {},
      "acme/bad-tiers": {},
      "acme/cached-tier": {
        cost: {
          ...cost,
          tiers: [
            {
              cache_read: 0.5,
              input: 3,
              output: 4,
              tier: { size: 10, type: "context" },
            },
          ],
        },
      },
      "acme/good": { cost: { ...cost, cache_read: 0.1 } },
      "acme/negative": {},
      "acme/open": {},
      "ghost/model": {},
      lonely: {},
    });
    expect(modelsDevCatalog({ providers: {} }), "no models").toBe(undefined);
    expect(modelsDevCatalog({ models: {} }), "no providers").toEqual({});
  });
});

describe("the models.dev feed", () => {
  it("fetches nothing with no url, and aborts an in-flight fetch on dispose", async () => {
    const disabled = createModelsDevFeed({
      fetch: fakeFetch(() => Promise.reject(new Error("must not fetch"))),
      url: "",
    });
    expect(await disabled.loaded, "disabled").toBe(undefined);

    let aborted = false;
    const live = createModelsDevFeed({
      fetch: fakeFetch(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          })
      ),
      url: "https://example.test/catalog.json",
    });
    live.dispose();
    expect(await live.loaded, "nothing loaded").toBe(undefined);
    expect(aborted, "fetch aborted").toBe(true);
  });

  it("retries an unreadable answer with backoff until disposed", async () => {
    const asked: number[] = [];
    const started = Date.now();
    const feed = createModelsDevFeed({
      fetch: fakeFetch(async () => {
        asked.push(Date.now() - started);
        return new Response("<html>", { status: 200 });
      }),
      retryFirstMs: 5,
      retryMaxMs: 10,
    });
    expect(await feed.loaded, "an unreadable answer").toBe(undefined);
    await new Promise((resolve) => setTimeout(resolve, 60));
    feed.dispose();
    const count = asked.length;
    expect(count, "retried").toBeGreaterThanOrEqual(3);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(asked.length, "stopped after dispose").toBe(count);
    expect(feed.current(), "still nothing").toBe(undefined);

    const redirected = createModelsDevFeed({
      fetch: fakeFetch(async () => new Response(null, { status: 302 })),
      retryFirstMs: 60_000,
    });
    expect(await redirected.loaded, "redirect refused").toBe(undefined);
    redirected.dispose();

    const syncThrow = createModelsDevFeed({
      fetch: fakeFetch(() => {
        throw new Error("sync transport boom");
      }),
      retryFirstMs: 60_000,
    });
    expect(await syncThrow.loaded, "sync throw handled").toBe(undefined);
    syncThrow.dispose();

    const protoPayload = JSON.parse(
      '{"models":{"__proto__/evil":{},"constructor/x":{}},"providers":{"__proto__":{"models":{"evil":{"cost":{"input":1,"output":2}}}}}}'
    ) as unknown;
    const protoCatalog = modelsDevCatalog(protoPayload);
    expect(protoCatalog).toBeDefined();
    expect(Object.getPrototypeOf(protoCatalog)).toBeNull();

    const syncUsage = createUsage({ clock: () => NOW });
    syncUsage.add({
      history: () => {
        throw new Error("sync history throw");
      },
      limits: () => {
        throw new Error("sync limits throw");
      },
      name: "sync-fail",
    });
    const syncSnap = await syncUsage.query("sync-fail", { since: NOW });
    expect(syncSnap.failed, "sync limits throw captured").toContain(
      "sync limits throw"
    );
    expect(syncSnap.consumptionFailed, "sync history throw captured").toContain(
      "sync history throw"
    );
  });
});
