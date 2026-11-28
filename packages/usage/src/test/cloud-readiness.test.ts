import { join } from "node:path";

import {
  defineProvider,
  listPrices,
  spendCap,
  window,
} from "@foundry/usage/provider";
import { anthropicBilling } from "@foundry/usage/providers/anthropic";
import { openaiBilling } from "@foundry/usage/providers/openai";
import { describe, expect, it, vi } from "vitest";

import { jsonLines } from "../providers/machine";
import { createUsage, mapWithConcurrency } from "../usage";
import { tempHome } from "./helpers/home";

const FIXED_NOW = new Date("2026-10-15T12:00:00Z");

describe("usage cloud-readiness fixes", () => {
  it("hides Account.credential and never exposes plaintext secrets", () => {
    const provider = defineProvider({
      credential: ({ secret }: { readonly secret: string }) => secret,
      id: "cloud",
      limits: async () => ({ limits: [] }),
    });
    const custom = provider({ name: "c", secret: "top-secret" });
    const billed = openaiBilling({
      adminKey: "sk-openai-super-secret",
      cap: 100,
      name: "oai",
    });
    for (const account of [custom, billed]) {
      expect("credential" in account).toBe(false);
      expect(JSON.stringify(account)).not.toContain("secret");
    }
  });

  it("validates UsageOptions upfront and injects clock, fetch, maxBillingPages, billingTimeoutMs, and async adminKey", async () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => createUsage({ maxBillingPages: bad })).toThrow(RangeError);
    }
    for (const bad of [0, -5, Number.NaN]) {
      expect(() => createUsage({ billingTimeoutMs: bad })).toThrow(RangeError);
    }

    const authHeaders: (string | null)[] = [];
    const seenSignals: (AbortSignal | undefined)[] = [];
    const fakeFetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        authHeaders.push(new Headers(init?.headers).get("authorization"));
        const page = new URL(url).searchParams.get("page");
        return Response.json({
          data: [
            {
              results: [
                { amount: { currency: "usd", value: page ? 7.5 : 12.5 } },
              ],
            },
          ],
          has_more: !page,
          next_page: page ? null : "p2",
        });
      }
    ) as unknown as typeof globalThis.fetch;

    const usage = createUsage({
      billingTimeoutMs: 50,
      clock: () => FIXED_NOW,
      fetch: fakeFetch,
      maxBillingPages: 5,
    });
    usage.add(
      openaiBilling({
        adminKey: async (options) => {
          seenSignals.push(options?.signal);
          return "  sk-trimmed-secret\n";
        },
        cap: 100,
        name: "org-openai",
        projectId: "proj-1",
      })
    );

    await expect(usage.budget("org-openai")).resolves.toMatchObject({
      asOf: FIXED_NOW,
      cap: 100,
      remaining: 80,
      spent: 20,
    });
    expect(authHeaders).toEqual([
      "Bearer sk-trimmed-secret",
      "Bearer sk-trimmed-secret",
    ]);
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);

    const capped = createUsage({
      clock: () => FIXED_NOW,
      fetch: fakeFetch,
      maxBillingPages: 1,
    });
    capped.add(
      openaiBilling({
        adminKey: "sk-static",
        cap: 100,
        name: "capped",
      })
    );
    expect((await capped.query("capped")).failed).toContain(
      "maximum page limit of 1"
    );

    usage.add(
      openaiBilling({
        adminKey: () => new Promise<string>(() => undefined),
        cap: 100,
        name: "slow-key",
      })
    );
    expect((await usage.query("slow-key")).failed).toBeDefined();
  });

  it("propagates AbortSignal in query(), budget(), and share()", async () => {
    const provider = defineProvider({
      credential: () => null,
      id: "abortable",
      limits: async (_cred, options) => {
        options?.signal?.throwIfAborted();
        return {
          limits: [
            spendCap({
              cap: 100,
              resetsAt: new Date("2026-11-01T00:00:00Z"),
              startsAt: new Date("2026-10-01T00:00:00Z"),
              used: 10,
            }),
            window.weekly({
              resetsAt: new Date("2026-10-20T12:00:00Z"),
              usedPercent: 20,
            }),
          ],
        };
      },
    });
    const usage = createUsage({ clock: () => FIXED_NOW });
    usage.add(provider({ name: "acct" }));

    const aborted = new AbortController();
    aborted.abort(new Error("pre-abort"));
    await expect(
      usage.query("acct", { signal: aborted.signal })
    ).rejects.toThrow("pre-abort");
    await expect(usage.query({ signal: aborted.signal })).rejects.toThrow(
      "pre-abort"
    );
    await expect(
      usage.budget("acct", { signal: aborted.signal })
    ).rejects.toThrow("pre-abort");
    await expect(
      usage.share("acct", "weekly", { signal: aborted.signal })
    ).rejects.toThrow("pre-abort");
  });

  it("handles ENOENT gracefully in jsonLines", async () => {
    const home = await tempHome();
    const items: unknown[] = [];
    for await (const entry of jsonLines(join(home, "vanished.jsonl"), [
      '"usage"',
    ])) {
      items.push(entry);
    }
    expect(items).toEqual([]);
  });

  it("skips history when history: false, supports queryAccount(), and caps concurrency", async () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createUsage({ concurrency: bad })).toThrow(RangeError);
      await expect(
        mapWithConcurrency([1, 2], bad, async (x) => x)
      ).rejects.toThrow(RangeError);
    }

    const started: number[] = [];
    await expect(
      mapWithConcurrency([1, 2, 3, 4], 1, async (item) => {
        started.push(item);
        if (item === 2) {
          throw new Error("boom");
        }
        return item;
      })
    ).rejects.toThrow("boom");
    expect(started).toEqual([1, 2]);

    const historyCalls: Date[] = [];
    let active = 0;
    let peak = 0;
    const provider = defineProvider({
      credential: ({ id }: { readonly id: string }) => id,
      history: async (_id, since) => {
        historyCalls.push(since);
        return { bySession: [], since, total: { outputTokens: 5 } };
      },
      id: "bounded",
      limits: async (_id, options) => {
        options?.signal?.throwIfAborted();
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return {
          limits: [
            window.weekly({
              resetsAt: new Date("2026-10-20T12:00:00Z"),
              usedPercent: 25,
            }),
          ],
        };
      },
    });

    const usage = createUsage({ clock: () => FIXED_NOW, concurrency: 2 });
    const account = provider({ id: "a", name: "a" });
    usage.add(account);
    for (const id of ["b", "c", "d", "e"]) {
      usage.add(provider({ id, name: id }));
    }

    const noHistory = await usage.query("a", { history: false });
    expect(noHistory.at).toEqual(FIXED_NOW);
    expect(noHistory.consumption).toBeUndefined();
    expect(historyCalls).toEqual([]);

    const allNoHistory = await usage.query({ history: false });
    expect(allNoHistory).toHaveLength(5);
    expect(peak).toBeLessThanOrEqual(2);
    expect(historyCalls).toEqual([]);

    const withHistory = await usage.query("a", { since: "1d" });
    expect(withHistory.consumption?.total).toEqual({ outputTokens: 5 });
    expect(historyCalls).toEqual([new Date("2026-10-14T12:00:00Z")]);

    expect(usage.remove("a")).toBe(true);
    expect(usage.remove("a")).toBe(false);
    await expect(usage.query("a")).rejects.toThrow('"a"');

    const stateless = await usage.queryAccount(account, { history: false });
    expect(stateless.name).toBe("a");
    expect(stateless.weekly?.usedPercent).toBe(25);
  });

  it("validates and routes custom billing baseUrl on openaiBilling and anthropicBilling", async () => {
    for (const badUrl of [
      "not-a-url",
      "http://billing.example.com",
      "http://localhost.evil.test",
      "ftp://api.openai.com",
      "https://user:pass@api.openai.com",
      "https://api.openai.com?foo=bar",
      "https://api.openai.com?",
      "https://api.openai.com#section",
      "https://api.openai.com#",
    ]) {
      expect(() =>
        openaiBilling({ adminKey: "sk-test", baseUrl: badUrl, cap: 10 })
      ).toThrow();
      expect(() =>
        anthropicBilling({ adminKey: "sk-test", baseUrl: badUrl, cap: 10 })
      ).toThrow();
    }

    const seenUrls: string[] = [];
    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      seenUrls.push(url);
      if (url.includes("/v1/organization/costs")) {
        return Response.json({
          data: [{ results: [{ amount: { currency: "usd", value: 4 } }] }],
          has_more: false,
          next_page: null,
        });
      }
      return Response.json({
        data: [{ cost: { amount: "1250", currency: "USD" } }],
        data_refreshed_at: FIXED_NOW.toISOString(),
        has_more: false,
        next_page: null,
      });
    }) as unknown as typeof globalThis.fetch;

    const usage = createUsage({ clock: () => FIXED_NOW, fetch: fakeFetch });
    usage.add(
      openaiBilling({
        adminKey: "sk-oai",
        baseUrl: "https://billing-proxy.example.test/prefix///",
        cap: 10,
        name: "oai-proxy",
      })
    );
    usage.add(
      openaiBilling({
        adminKey: "sk-oai",
        baseUrl: "http://127.0.0.1:8787/",
        cap: 10,
        name: "oai-loopback",
      })
    );
    usage.add(
      anthropicBilling({
        adminKey: "sk-ant",
        baseUrl: "http://[::1]:8787/proxy/",
        cap: 50,
        name: "ant-loopback",
      })
    );

    await expect(usage.budget("oai-proxy")).resolves.toMatchObject({
      spent: 4,
    });
    await expect(usage.budget("oai-loopback")).resolves.toMatchObject({
      spent: 4,
    });
    await expect(usage.budget("ant-loopback")).resolves.toMatchObject({
      spent: 12.5,
    });
    expect(
      seenUrls[0]?.startsWith(
        "https://billing-proxy.example.test/prefix/v1/organization/costs?"
      )
    ).toBe(true);
    expect(
      seenUrls[1]?.startsWith("http://127.0.0.1:8787/v1/organization/costs?")
    ).toBe(true);
    expect(
      seenUrls[2]?.startsWith(
        "http://[::1]:8787/proxy/v1/organizations/analytics/cost?"
      )
    ).toBe(true);
  });

  it("supports injectable catalog in listPrices and mid-flight AbortSignal cancellation", async () => {
    const price = listPrices("anthropic", {
      "anthropic/claude-test": {
        cost: { cache_read: 0.5, cache_write: 2, input: 3, output: 15 },
      },
    });
    expect(
      price("claude-test", {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      })
    ).toEqual({
      amount: { amount: 18, unit: "usd" },
      basis: "priced",
    });
    expect(price("unknown-model", { inputTokens: 100 })).toBeUndefined();

    const slowProvider = defineProvider({
      credential: () => null,
      id: "slow",
      limits: async (_cred, options) => {
        options?.signal?.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 50);
          options?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(options.signal?.reason ?? new Error("aborted"));
            },
            { once: true }
          );
        });
        return { limits: [] };
      },
    });
    const usage = createUsage({ clock: () => FIXED_NOW });
    usage.add(slowProvider({ name: "slow" }));

    const mid = new AbortController();
    const pending = usage.query("slow", { history: false, signal: mid.signal });
    mid.abort(new Error("mid-flight-abort"));
    await expect(pending).rejects.toThrow("mid-flight-abort");
  });
});
