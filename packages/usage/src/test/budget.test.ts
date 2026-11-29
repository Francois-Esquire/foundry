import { spendCap, window } from "@foundry/usage/provider";
import { afterEach, describe, expect, it, vi } from "vitest";

import { billingAccount } from "../billing-account";
import { createUsage } from "../usage";

const NOW = new Date("2026-12-19T12:34:56Z");
const START = new Date("2026-12-01T00:00:00Z");
const RESET = new Date("2027-01-01T00:00:00Z");

const fakeAccount = (
  limits: () => Promise<{
    limits: ReturnType<typeof spendCap | typeof window.weekly>[];
  }>
) => ({
  history: vi.fn(),
  limits,
  name: "work",
  provider: { defaultAccount: async () => undefined, id: "fake" },
});

afterEach(() => {
  vi.useRealTimers();
});

describe("usage.budget", () => {
  it("reads a reported spend cap without touching history and preserves overages", async () => {
    vi.setSystemTime(NOW);
    let spent = 180;
    const account = fakeAccount(async () => ({
      limits: [
        window.weekly({ usedPercent: 20 }),
        spendCap({ cap: 500, resetsAt: RESET, used: spent }),
      ],
    }));
    const usage = createUsage();
    usage.add(account);
    await expect(usage.budget("work")).resolves.toEqual({
      asOf: NOW,
      cap: 500,
      currency: "USD",
      remaining: 320,
      resetsAt: RESET,
      share: 0.64,
      spent: 180,
    });
    spent = 625;
    await expect(usage.budget("work")).resolves.toMatchObject({
      remaining: 0,
      share: 0,
      spent: 625,
    });
    expect(account.history).not.toHaveBeenCalled();
  });

  it("rejects unknown accounts and provider errors, while returning undefined for allowance-only and expired readings", async () => {
    vi.setSystemTime(NOW);
    const usage = createUsage();
    usage.add(
      fakeAccount(async () => ({ limits: [window.weekly({ usedPercent: 0 })] }))
    );
    usage.add({
      ...fakeAccount(async () => {
        throw new Error("provider unavailable");
      }),
      name: "failed",
    });
    usage.add({
      ...fakeAccount(async () => ({
        limits: [spendCap({ cap: 100, resetsAt: NOW, used: 100 })],
      })),
      name: "expired",
    });
    await expect(usage.budget("missing")).rejects.toThrow('"missing"');
    await expect(usage.budget("failed")).rejects.toThrow(
      "provider unavailable"
    );
    await expect(usage.budget("work")).resolves.toBeUndefined();
    await expect(usage.budget("expired")).resolves.toBeUndefined();
  });

  it("reads one shared weekly budget without a provider and follows its reset", async () => {
    const weekStart = new Date("2026-12-14T00:00:00Z");
    const weekReset = new Date("2026-12-21T00:00:00Z");
    vi.setSystemTime(NOW);
    const readSpend = vi.fn().mockReturnValue({
      resetsAt: weekReset,
      spent: 300,
      startsAt: weekStart,
    });
    const usage = createUsage();
    const name = usage.add(
      billingAccount({
        billing: { cap: 500, readSpend },
        name: "shared",
      })
    );
    expect(readSpend).not.toHaveBeenCalled();
    await expect(usage.budget(name)).resolves.toMatchObject({
      remaining: 200,
      resetsAt: weekReset,
      share: 0.4,
      spent: 300,
      startsAt: weekStart,
    });
    expect(readSpend).toHaveBeenCalledOnce();

    vi.setSystemTime(weekReset);
    await expect(usage.budget(name)).resolves.toBeUndefined();
    readSpend.mockResolvedValue({
      resetsAt: new Date("2026-12-28T00:00:00Z"),
      spent: 0,
      startsAt: weekReset,
    });
    await expect(usage.budget(name)).resolves.toMatchObject({
      remaining: 500,
      share: 1,
      spent: 0,
      startsAt: weekReset,
    });
  });

  it("includes shared budgets in account queries without assigning them a provider", async () => {
    vi.setSystemTime(NOW);
    const usage = createUsage();
    const account = fakeAccount(async () => ({ limits: [] }));
    usage.use(account.provider);
    usage.add({ ...account, name: account.provider.id });
    const name = usage.add({
      billing: {
        cap: 500,
        readSpend: () => ({ resetsAt: RESET, spent: 300, startsAt: START }),
      },
      name: "shared",
    });
    const snapshot = await usage.query(name);
    expect(snapshot).not.toHaveProperty("provider");
    expect(snapshot.spendCap).toMatchObject({
      headroom: { remaining: 200 },
      used: { amount: 300 },
    });
    expect((await usage.query()).map(({ name: entry }) => entry)).toEqual([
      "fake",
      "shared",
    ]);
    await expect(usage.query({ provider: "fake" })).resolves.toMatchObject([
      { name: "fake", provider: "fake" },
    ]);
    await expect(usage.initialize()).resolves.toMatchObject([{ name: "fake" }]);
  });
});
