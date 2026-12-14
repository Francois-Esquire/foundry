import {
  budgetAccount,
  createUsage,
  isBudgetAccount,
  parseGatewayBudget,
} from "@foundry/usage";
import { defineProvider, quantities, window } from "@foundry/usage/provider";
import { describe, expect, it } from "vitest";

const NOW = new Date("2026-10-27T12:00:00Z");
const NEXT_MONTH = new Date("2026-11-01T00:00:00Z");
const PREV_MONTH = new Date("2026-10-01T00:00:00Z");

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });

describe("BudgetAccount primitive", () => {
  it("sweeps LiteLLM endpoint, shared harness binding, in-flight coalescing, prepaid balance, and custom readers", async () => {
    let now = NOW;
    let litellmCalls = 0;
    let litellmSpend = 42.5;
    let lastAuthHeader: string | null = null;
    let lastRedirect: RequestInit["redirect"];

    const litellm = budgetAccount({
      endpoint: {
        fetch: async (_url, init) => {
          litellmCalls += 1;
          lastAuthHeader = new Headers(init?.headers).get("authorization");
          lastRedirect = init?.redirect;
          await new Promise((resolve) => setTimeout(resolve, 15));
          return jsonResponse({
            info: {
              budget_duration: "30d",
              budget_reset_at: NEXT_MONTH.toISOString(),
              key_alias: "eng-shared-key",
              max_budget: 500,
              spend: litellmSpend,
            },
            key: "sk-redacted",
          });
        },
        headers: async () => ({ Authorization: "Bearer sk-corp-secret" }),
        url: "https://litellm.internal/key/info",
      },
      name: "litellm",
      targets: ["claude-code", "codex"],
    });

    expect(isBudgetAccount(litellm), "recognized as BudgetAccount").toBe(true);
    expect(litellm.targets, "normalized targets").toEqual([
      "claude-code",
      "codex",
    ]);

    const claudeProvider = defineProvider({
      credential: () => ({}),
      history: async (_cred, since) => ({
        bySession: [],
        since,
        total: quantities({ inputTokens: 12_000, outputTokens: 3000 }),
      }),
      id: "anthropic",
      limits: async () => ({
        limits: [window.weekly({ usedPercent: 99 })],
      }),
    });

    const codexProvider = defineProvider({
      credential: () => ({}),
      id: "openai",
      limits: async () => ({
        limits: [window.weekly({ usedPercent: 88 })],
      }),
    });

    const claudeBound = litellm.bind(claudeProvider({ name: "claude-code" }));
    const codexBound = litellm.bind(codexProvider({ name: "codex" }));

    const usage = createUsage({ clock: () => now });
    usage.add(litellm);
    usage.add(claudeBound);
    usage.add(codexBound);

    const all = await usage.query();
    expect(litellmCalls, "concurrent query coalesces into 1 HTTP call").toBe(1);
    expect(lastAuthHeader, "resolved async auth header").toBe(
      "Bearer sk-corp-secret"
    );
    expect(lastRedirect, "disables redirects to prevent header leaks").toBe(
      "error"
    );

    const byName = new Map(all.map((snapshot) => [snapshot.name, snapshot]));
    expect(byName.get("litellm"), "dedicated budget snapshot").toMatchObject({
      billing: "metered",
      identity: { id: "eng-shared-key", plan: "30d" },
      name: "litellm",
      spendCap: {
        cap: { amount: 500, unit: "usd" },
        exhausted: false,
        headroom: { remaining: 457.5, share: 0.915, unit: "usd" },
        resetsAt: NEXT_MONTH,
        used: { amount: 42.5, unit: "usd" },
      },
    });
    expect(
      byName.get("claude-code"),
      "bound claude-code keeps provider, window, & history while adding shared spendCap"
    ).toMatchObject({
      billing: "allowance",
      consumption: {
        total: { inputTokens: 12_000, outputTokens: 3000 },
      },
      identity: { id: "eng-shared-key", plan: "30d" },
      name: "claude-code",
      provider: "anthropic",
      spendCap: {
        cap: { amount: 500, unit: "usd" },
        exhausted: false,
        used: { amount: 42.5, unit: "usd" },
      },
      weekly: { usedPercent: 99 },
    });
    expect(
      byName.get("codex"),
      "bound codex keeps its window while sharing budget and identity"
    ).toMatchObject({
      identity: { id: "eng-shared-key", plan: "30d" },
      name: "codex",
      provider: "openai",
      spendCap: {
        cap: { amount: 500, unit: "usd" },
        used: { amount: 42.5, unit: "usd" },
      },
      weekly: { usedPercent: 88 },
    });

    // Next query hits the endpoint fresh (no stale caching across queries).
    litellmSpend = 525;
    const budgetView = await usage.budget("claude-code");
    expect(litellmCalls, "fresh HTTP call on subsequent query").toBe(2);
    expect(budgetView, "exhausted budget view").toEqual({
      asOf: NOW,
      cap: 500,
      currency: "USD",
      remaining: 0,
      resetsAt: NEXT_MONTH,
      share: 0,
      spent: 525,
    });
    expect(
      (await usage.query("litellm")).spendCap?.exhausted,
      "exhausted on snapshot"
    ).toBe(true);

    // Custom POST endpoint with JSON body, custom parser, and configured cap fallback.
    let postedMethod: string | undefined;
    let postedBody: string | undefined;
    let postedContentType: string | null = null;
    const postBudget = budgetAccount({
      cap: 200,
      endpoint: {
        body: { team: "platform" },
        fetch: async (_url, init) => {
          postedMethod = init?.method;
          postedBody = String(init?.body ?? "");
          postedContentType = new Headers(init?.headers).get("content-type");
          return jsonResponse({ teamSpendUsd: 75 });
        },
        parse: (payload) => {
          const data = payload as { teamSpendUsd: number };
          return { spent: data.teamSpendUsd };
        },
        url: "https://proxy.corp/api/spend",
      },
      label: "Enterprise Proxy",
      name: "corp-proxy",
    });
    usage.add(postBudget);
    expect(
      await usage.budget("corp-proxy"),
      "POST endpoint with cap fallback"
    ).toEqual({
      asOf: NOW,
      cap: 200,
      currency: "USD",
      remaining: 125,
      share: 0.625,
      spent: 75,
    });
    expect(postedMethod, "defaults to POST when body present").toBe("POST");
    expect(postedContentType, "auto JSON content-type").toBe(
      "application/json"
    );
    expect(postedBody, "serialized JSON body").toBe('{"team":"platform"}');
    expect(
      (await usage.query("corp-proxy")).identity,
      "fallback identity from name and label"
    ).toEqual({ id: "corp-proxy", plan: "Enterprise Proxy" });

    // Prepaid remaining-only budget and custom reader.
    const prepaid = budgetAccount({
      name: "prepaid-pool",
      read: () => ({ remaining: 140.25 }),
    });
    usage.add(prepaid);
    expect(await usage.query("prepaid-pool"), "prepaid balance").toMatchObject({
      balance: {
        exhausted: false,
        headroom: { remaining: 140.25, unit: "usd" },
        remaining: { amount: 140.25, unit: "usd" },
      },
      billing: "prepaid",
    });

    // Remaining + cap derives spent automatically.
    const derived = budgetAccount({
      cap: 300,
      name: "derived-spend",
      read: () => ({ remaining: 90, startsAt: PREV_MONTH }),
    });
    usage.add(derived);
    expect(await usage.budget("derived-spend"), "derived spent").toEqual({
      asOf: NOW,
      cap: 300,
      currency: "USD",
      remaining: 90,
      share: 0.3,
      spent: 210,
      startsAt: PREV_MONTH,
    });

    // Built-in parser handles LiteLLM user_info & team_info shapes too.
    expect(
      parseGatewayBudget({
        user_id: "u-1",
        user_info: {
          max_budget: 100,
          spend: 25,
          user_email: "alice@corp.com",
        },
      }),
      "LiteLLM user_info"
    ).toEqual({
      cap: 100,
      identity: { email: "alice@corp.com", id: "u-1" },
      spent: 25,
    });
    expect(
      parseGatewayBudget({
        team_info: {
          max_budget: "1000",
          spend: "250.5",
          team_alias: "Platform",
        },
      }),
      "LiteLLM team_info with numeric strings"
    ).toEqual({
      cap: 1000,
      identity: { id: "Platform" },
      spent: 250.5,
    });

    // Advance past reset -> period expired returns empty limits & undefined budget.
    now = NEXT_MONTH;
    expect(await usage.budget("litellm"), "expired period").toBe(undefined);
    expect((await usage.query("litellm")).limits, "expired limits").toEqual([]);
  });

  it("validates options, reports HTTP errors cleanly, and isolates per-waiter aborts", async () => {
    expect(() => budgetAccount({ name: "  ", read: () => undefined })).toThrow(
      "non-empty name"
    );
    expect(() =>
      budgetAccount({ cap: -1, name: "bad-cap", read: () => undefined })
    ).toThrow("nonnegative USD cap");
    expect(() =>
      budgetAccount({
        name: "bad-timeout",
        read: () => undefined,
        timeoutMs: 0,
      })
    ).toThrow("timeoutMs");
    expect(() => budgetAccount({ name: "neither" })).toThrow(
      "exactly one of `endpoint` or `read`"
    );
    expect(() =>
      budgetAccount({
        endpoint: { url: "https://example.com" },
        name: "both",
        read: () => undefined,
      })
    ).toThrow("exactly one of `endpoint` or `read`");

    const usage = createUsage({ clock: () => NOW });
    usage.add(
      budgetAccount({
        endpoint: {
          fetch: async () => new Response("unauthorized", { status: 401 }),
          url: "https://litellm.internal/key/info",
        },
        name: "failing",
      })
    );
    const failedSnapshot = await usage.query("failing");
    expect(failedSnapshot.failed, "HTTP 401 surfaced on snapshot").toContain(
      "HTTP 401"
    );
    await expect(
      usage.budget("failing"),
      "budget rejects on HTTP error"
    ).rejects.toThrow("HTTP 401");

    // In-flight coalescing with partial abort: aborting waiter 1 does not fail waiter 2.
    let underlyingAborted = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = budgetAccount({
      name: "slow",
      read: async ({ signal }) => {
        signal.addEventListener("abort", () => {
          underlyingAborted = true;
        });
        await gate;
        return { cap: 100, spent: 10 };
      },
    });
    usage.add(slow);

    const abort1 = new AbortController();
    const p1 = usage.budget("slow", { signal: abort1.signal });
    const p2 = usage.budget("slow");
    abort1.abort(new Error("caller 1 cancelled"));

    await expect(p1, "waiter 1 aborted").rejects.toThrow("caller 1 cancelled");
    expect(underlyingAborted, "underlying fetch still alive for waiter 2").toBe(
      false
    );
    release();
    expect(await p2, "waiter 2 succeeds").toMatchObject({
      cap: 100,
      remaining: 90,
      spent: 10,
    });
  });

  it("enforces HTTPS for credentials, bounds response size, isolates per-caller timeouts, clears aborted flights, and keeps parser scopes consistent", async () => {
    const usage = createUsage({ clock: () => NOW });

    // Refuses plaintext HTTP on non-loopback hosts even without credential headers, and never invokes fetch.
    let insecureFetchCalls = 0;
    usage.add(
      budgetAccount({
        endpoint: {
          fetch: async () => {
            insecureFetchCalls += 1;
            return jsonResponse({ max_budget: 100, spend: 10 });
          },
          url: "http://litellm.corp.internal/key/info?token=secret",
        },
        name: "insecure-http",
      })
    );
    await expect(
      usage.budget("insecure-http"),
      "blocks plaintext HTTP to non-loopback host"
    ).rejects.toThrow("plaintext HTTP");
    expect(insecureFetchCalls, "fetch never invoked for plaintext HTTP").toBe(
      0
    );

    // Allows loopback HTTP with credentials.
    usage.add(
      budgetAccount({
        endpoint: {
          fetch: async () => jsonResponse({ max_budget: 100, spend: 10 }),
          headers: { Authorization: "Bearer local-dev" },
          url: "http://127.0.0.1:4000/key/info",
        },
        name: "loopback-http",
      })
    );
    expect(
      await usage.budget("loopback-http"),
      "allows loopback HTTP"
    ).toMatchObject({ cap: 100, remaining: 90, spent: 10 });

    // Rejects oversized JSON responses.
    usage.add(
      budgetAccount({
        endpoint: {
          fetch: async () =>
            jsonResponse({
              max_budget: 100,
              padding: "x".repeat(512),
              spend: 10,
            }),
          maxBytes: 128,
          url: "https://litellm.internal/key/info",
        },
        name: "oversized",
      })
    );
    await expect(
      usage.budget("oversized"),
      "rejects oversized response"
    ).rejects.toThrow("maximum allowed size");

    // Independent caller timeouts: short first caller does not abort a longer second caller.
    const slowRead = budgetAccount({
      name: "independent-deadlines",
      read: async ({ signal }) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 60);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true }
          );
        });
        return { cap: 100, spent: 25 };
      },
    });
    usage.add(slowRead);
    const shortCaller = usage.budget("independent-deadlines", {
      billingTimeoutMs: 15,
    });
    const longCaller = usage.budget("independent-deadlines", {
      billingTimeoutMs: 2000,
    });
    await expect(shortCaller, "short caller times out").rejects.toThrow();
    expect(
      await longCaller,
      "long caller completes despite short caller timeout"
    ).toMatchObject({ cap: 100, remaining: 75, spent: 25 });

    // Aborting the sole waiter synchronously prevents the deferred reader from starting and clears inFlight.
    let readCount = 0;
    const restartable = budgetAccount({
      name: "sync-clear",
      read: async () => {
        readCount += 1;
        return { cap: 50, spent: 5 };
      },
    });
    usage.add(restartable);
    const abortSole = new AbortController();
    const cancelled = usage.budget("sync-clear", { signal: abortSole.signal });
    abortSole.abort(new Error("cancelled"));
    const immediateNext = usage.budget("sync-clear");
    await expect(cancelled, "sole waiter aborted").rejects.toThrow("cancelled");
    expect(
      await immediateNext,
      "immediate next caller starts fresh flight"
    ).toMatchObject({ cap: 50, remaining: 45, spent: 5 });
    expect(readCount, "aborted reader never started before fresh flight").toBe(
      1
    );

    // Concurrent callers with different clocks evaluate period boundaries against their own clock.
    let clockReadCalls = 0;
    const sharedClockBudget = budgetAccount({
      name: "per-caller-clock",
      read: async () => {
        clockReadCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { cap: 100, resetsAt: NEXT_MONTH, spent: 20 };
      },
    });
    usage.add(sharedClockBudget);
    const [beforeReset, afterReset] = await Promise.all([
      sharedClockBudget.limits({ clock: () => NOW }),
      sharedClockBudget.limits({ clock: () => NEXT_MONTH }),
    ]);
    expect(clockReadCalls, "coalesces raw read across distinct clocks").toBe(1);
    expect(beforeReset.limits.length, "active before reset").toBe(1);
    expect(afterReset.limits.length, "expired at reset").toBe(0);

    // parseGatewayBudget never mixes cap and spend from different scopes, and unaliased keys never inherit team_id.
    expect(
      parseGatewayBudget({
        info: { max_budget: null, spend: 40, team_id: "platform" },
        team_info: { max_budget: 1000, spend: 500 },
      }),
      "single primary scope and no parent team_id fallback for unaliased key"
    ).toEqual({ spent: 40 });
  });
});
