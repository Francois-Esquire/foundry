import { join } from "node:path";

import {
  billingAccount,
  defineProvider,
  listPrices,
  spendCap,
  window,
} from "@foundry/usage/provider";
import { describe, expect, it } from "vitest";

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
    const hiddenToken = "billing-top-secret";
    const billed = billingAccount({
      billing: {
        cap: 100,
        readSpend: () =>
          hiddenToken.length > 0
            ? undefined
            : { resetsAt: FIXED_NOW, spent: 0, startsAt: FIXED_NOW },
      },
      name: "billed",
    });
    for (const account of [custom, billed]) {
      expect("credential" in account).toBe(false);
      expect(JSON.stringify(account)).not.toContain("secret");
    }
  });

  it("validates UsageOptions upfront and injects clock, billingTimeoutMs, and signal into billingAccount", async () => {
    for (const bad of [0, -5, Number.NaN]) {
      expect(() => createUsage({ billingTimeoutMs: bad })).toThrow(RangeError);
    }

    const seenSignals: (AbortSignal | undefined)[] = [];
    const usage = createUsage({
      billingTimeoutMs: 50,
      clock: () => FIXED_NOW,
    });
    usage.add(
      billingAccount({
        billing: {
          cap: 100,
          readSpend: async (options) => {
            seenSignals.push(options?.signal);
            return {
              resetsAt: new Date("2026-11-01T00:00:00Z"),
              spent: 20,
              startsAt: new Date("2026-10-01T00:00:00Z"),
            };
          },
        },
        name: "org-billing",
      })
    );

    await expect(usage.budget("org-billing")).resolves.toMatchObject({
      asOf: FIXED_NOW,
      cap: 100,
      remaining: 80,
      spent: 20,
    });
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);

    const aborted = new AbortController();
    aborted.abort(new Error("caller-aborted"));
    await expect(
      usage.budget("org-billing", { signal: aborted.signal })
    ).rejects.toThrow("caller-aborted");

    usage.add(
      billingAccount({
        billing: {
          cap: 100,
          readSpend: () => new Promise(() => undefined),
        },
        name: "slow-billing",
      })
    );
    expect((await usage.query("slow-billing")).failed).toBeDefined();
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

  it("skips history when history: false and caps concurrency", async () => {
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
