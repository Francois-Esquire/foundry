import { Models, type Provider } from "@foundry/models";
import { type Account, createUsage, meteredAccount } from "@foundry/usage";
import {
  credits,
  window as limitWindow,
  spendCap,
} from "@foundry/usage/provider";
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderUsageReport } from "../src/model/provider-usage";
import {
  formatAge,
  formatContextWindow,
  formatDurationMs,
  formatTokenCount,
  modelPriceRows,
  providerAccountDetail,
  providerAccountRow,
} from "../src/tui/state/provider-usage";
import { DashboardView } from "../src/tui/views/dashboard";
import {
  createProviderUsageCache,
  gateUsage,
} from "../src/workspace/provider-usage";
import { flush, frameWith, mount, press, unmount } from "./helpers/render";

afterEach(unmount);

function fakeProvider(id: string, models: Provider["models"]): Provider {
  return {
    available: true,
    id,
    languageModel: () => {
      throw new Error("not used");
    },
    models,
  };
}

describe("provider usage cache and report", () => {
  it("sweeps allowance, credits, spend cap, failed, metered, untracked providers, caching, deduplication, and force refresh", async () => {
    let queries = 0;
    let now = Date.parse("2026-12-01T12:00:00.000Z");

    const claudeAccount: Account = {
      billing: "allowance",
      history: async (since) => ({
        bySession: [],
        charge: { amount: { amount: 38.2, unit: "usd" }, basis: "notional" },
        since,
        total: {
          cachedInputTokens: 420_000,
          cacheWriteTokens: 50_000,
          inputTokens: 1_200_000,
          outputTokens: 180_000,
          reasoningTokens: 45_000,
        },
      }),
      limits: async () => {
        queries += 1;
        return {
          identity: {
            email: "dev@foundry.sh",
            id: "dev@foundry.sh",
            plan: "max",
          },
          limits: [
            limitWindow.hourly({
              hours: 5,
              resetsAt: new Date(now + 2 * 3_600_000 + 14 * 60_000),
              usedPercent: 42,
            }),
            limitWindow.weekly({
              resetsAt: new Date(now + 3 * 86_400_000 + 4 * 3_600_000),
              usedPercent: 74,
            }),
            limitWindow.weekly({
              model: "Opus",
              resetsAt: new Date(now + 3 * 86_400_000),
              usedPercent: 95,
            }),
            spendCap({
              cap: 50,
              resetsAt: new Date(now + 10 * 86_400_000),
              used: 18.4,
            }),
          ],
        };
      },
      name: "claude-code",
      provider: {
        defaultAccount: async () => undefined,
        id: "anthropic",
      },
    };

    const codexAccount: Account = {
      billing: "allowance",
      history: async () => undefined,
      limits: async () => ({
        identity: { id: "acct-codex", plan: "pro" },
        limits: [
          limitWindow.weekly({
            resetsAt: new Date(now + 5 * 86_400_000),
            usedPercent: 100,
          }),
          limitWindow.custom({
            duration: 12 * 3_600_000,
            resetsAt: new Date(now + 6 * 3_600_000),
            usedPercent: 100,
          }),
          credits({ remaining: 120 }),
        ],
      }),
      name: "codex",
      provider: {
        defaultAccount: async () => undefined,
        id: "openai",
      },
    };

    const brokenAccount: Account = {
      history: async () => undefined,
      limits: async () => {
        throw new Error("CLI timed out");
      },
      name: "broken-cli",
    };

    const usage = createUsage({ clock: () => new Date(now) });
    usage.add(claudeAccount);
    usage.add(codexAccount);
    usage.add(
      meteredAccount({
        name: "vercel",
        unsupported: "API key has no reported limits.",
      })
    );
    usage.add(brokenAccount);

    const models = new Models();
    models.setProviders([
      fakeProvider("claude-code", [
        {
          costs: {
            cachedInput: 0.3,
            cacheWrite: 3.75,
            input: 3,
            output: 15,
          },
          id: "claude-sonnet-4",
          kind: "text",
          label: "Claude Sonnet 4",
          limits: { maxInputTokens: 200_000, maxOutputTokens: 16_000 },
          modelId: "claude-sonnet-4",
          vendor: "anthropic",
        },
      ]),
      fakeProvider("openai", [
        {
          id: "gpt-5-mini",
          kind: "text",
          label: "GPT-5 mini",
          modelId: "gpt-5-mini",
          vendor: "openai",
        },
      ]),
      fakeProvider("pi", [
        {
          id: "gemini-2.5-pro",
          kind: "text",
          label: "Gemini 2.5 Pro",
          limits: { maxInputTokens: 1_000_000 },
          modelId: "gemini-2.5-pro",
          vendor: "google",
        },
      ]),
    ]);

    const cache = createProviderUsageCache({
      clock: () => now,
      models,
      ttlMs: 60_000,
      usage,
    });

    const [first, second] = await Promise.all([cache.read(), cache.read()]);
    expect(queries, "deduplicated concurrent read").toBe(1);
    expect(first, "same report reference").toBe(second);

    expect(
      first.accounts.map((a) => a.name),
      "account names"
    ).toEqual(["claude-code", "codex", "vercel", "broken-cli", "pi"]);

    const [claude, codex, , broken, pi] = first.accounts;
    expect(claude?.hourly?.usedPercent, "claude hourly %").toBe(42);
    expect(claude?.weekly?.usedPercent, "claude weekly %").toBe(74);
    expect(claude?.modelWindows, "per-model weekly window").toHaveLength(1);
    expect(claude?.modelWindows[0]?.model, "per-model name").toBe("Opus");
    expect(claude?.spendCap?.usedUsd, "claude spend cap used").toBe(18.4);
    expect(claude?.consumption?.totalTokens, "claude consumption total").toBe(
      1_850_000
    );
    expect(claude?.consumption?.chargeUsd, "claude notional charge").toBe(38.2);

    expect(codex?.weekly?.exhausted, "codex weekly exhausted").toBe(true);
    expect(
      codex?.customWindows,
      "codex account-wide custom window preserved"
    ).toHaveLength(1);
    expect(
      codex?.customWindows?.[0]?.exhausted,
      "codex custom window exhausted"
    ).toBe(true);
    expect(codex?.credits?.remaining, "codex credit balance").toBe(120);

    expect(broken?.failed, "broken account error").toBe("CLI timed out");

    expect(pi?.unsupported, "untracked provider note").toContain(
      "does not report"
    );

    expect(first.prices, "model price count").toHaveLength(3);
    expect(first.prices[0], "first model list price").toMatchObject({
      cachedInputPer1M: 0.3,
      cacheWritePer1M: 3.75,
      inputPer1M: 3,
      modelId: "claude-sonnet-4",
      outputPer1M: 15,
      provider: "claude-code",
    });

    now += 30_000;
    const cached = await cache.read();
    expect(queries, "within TTL").toBe(1);
    expect(cached.accounts, "cached accounts reused").toBe(first.accounts);
    expect(cached.fetchedAt, "cached timestamp reused").toBe(first.fetchedAt);

    const forced = await cache.read({ force: true });
    expect(queries, "after force refresh").toBe(2);
    expect(forced.fetchedAt, "forced timestamp updated").toBe(now);

    now += 61_000;
    await cache.read();
    expect(queries, "after TTL expiry").toBe(3);
  });

  it("skips all credential and history reads when usageAccess is disabled and clears cached snapshots on toggle", async () => {
    let limitReads = 0;
    let historyReads = 0;
    let allowed = false;
    const now = Date.parse("2026-12-01T12:00:00.000Z");

    const account: Account = {
      billing: "allowance",
      history: async () => {
        historyReads += 1;
      },
      limits: async () => {
        limitReads += 1;
        return {
          limits: [limitWindow.weekly({ usedPercent: 30 })],
        };
      },
      name: "claude-code",
      provider: {
        defaultAccount: async () => undefined,
        id: "anthropic",
      },
    };

    const usage = createUsage({ clock: () => new Date(now) });
    usage.add(account);

    const models = new Models();
    models.setProviders([
      fakeProvider("claude-code", [
        {
          costs: { input: 3, output: 15 },
          id: "claude-sonnet-4",
          kind: "text",
          label: "Claude Sonnet 4",
          modelId: "claude-sonnet-4",
          vendor: "anthropic",
        },
      ]),
    ]);

    const cache = createProviderUsageCache({
      clock: () => now,
      models,
      usage,
      usageAccess: () => allowed,
    });

    const blocked = await cache.read();
    expect(limitReads, "no limit reads when disabled").toBe(0);
    expect(historyReads, "no history reads when disabled").toBe(0);
    expect(blocked.accounts, "disabled account reported cleanly").toEqual([
      {
        at: "2026-12-01T12:00:00.000Z",
        modelWindows: [],
        name: "claude-code",
        provider: "anthropic",
        unsupported: "Local provider usage access is disabled in settings.",
      },
    ]);
    expect(blocked.prices, "catalog list prices stay available").toHaveLength(
      1
    );

    await cache.read({ force: true });
    expect(limitReads, "force refresh still skips when disabled").toBe(0);
    expect(historyReads, "force refresh still skips history").toBe(0);

    allowed = true;
    const live = await cache.read();
    expect(limitReads, "queries once re-enabled").toBe(1);
    expect(historyReads, "history read once re-enabled").toBe(1);
    expect(live.accounts[0]?.weekly?.usedPercent, "live window returned").toBe(
      30
    );

    allowed = false;
    const disabledAgain = await cache.read();
    expect(limitReads, "no new reads after disabling").toBe(1);
    expect(disabledAgain.accounts[0]?.weekly, "stale window cleared").toBe(
      undefined
    );
    expect(
      disabledAgain.accounts[0]?.unsupported,
      "disabled reason shown"
    ).toContain("disabled");

    allowed = true;
    await cache.read();
    expect(limitReads, "cache was cleared when disabled").toBe(2);
  });

  it("aborts and invalidates in-flight queries when usageAccess is disabled mid-flight, and gates shared Usage queries", async () => {
    let allowed = true;
    let limitReads = 0;
    let historyReads = 0;
    let observedSignal: AbortSignal | undefined;
    let releaseLimits: (() => void) | undefined;
    const now = Date.parse("2026-12-01T12:00:00.000Z");

    const account: Account = {
      billing: "allowance",
      history: async () => {
        historyReads += 1;
      },
      limits: async (callOptions) => {
        limitReads += 1;
        observedSignal = callOptions?.signal;
        await new Promise<void>((resolve) => {
          releaseLimits = resolve;
        });
        return {
          identity: { email: "secret@foundry.sh", id: "secret@foundry.sh" },
          limits: [limitWindow.weekly({ usedPercent: 40 })],
        };
      },
      name: "claude-code",
      provider: {
        defaultAccount: async () => undefined,
        id: "anthropic",
      },
    };

    const rawUsage = createUsage({ clock: () => new Date(now) });
    rawUsage.add(account);
    const usage = gateUsage(
      rawUsage,
      () => allowed,
      () => new Date(now)
    );

    const models = new Models();
    const cache = createProviderUsageCache({
      clock: () => now,
      models,
      usage,
      usageAccess: () => allowed,
    });

    const pending = cache.read();
    expect(limitReads, "query started").toBe(1);

    allowed = false;
    const disabledRead = await cache.read();
    expect(observedSignal?.aborted, "in-flight signal aborted").toBe(true);
    expect(
      disabledRead.accounts[0]?.unsupported,
      "disabled immediately"
    ).toContain("disabled");

    releaseLimits?.();
    const settled = await pending;
    expect(settled.accounts[0]?.identity, "sensitive identity redacted").toBe(
      undefined
    );
    expect(settled.accounts[0]?.weekly, "sensitive window redacted").toBe(
      undefined
    );
    expect(
      settled.accounts[0]?.unsupported,
      "pending resolves disabled"
    ).toContain("disabled");

    const directAll = await usage.query();
    const directOne = await usage.query("claude-code");
    const directShare = await usage.share("claude-code", "weekly");
    const directBudget = await usage.budget("claude-code");
    const [listedAccount] = usage.list();
    const listedLimits = await listedAccount?.limits();
    const listedHistory = await listedAccount?.history(new Date(now));
    expect(limitReads, "gated Usage never reads limits when disabled").toBe(1);
    expect(historyReads, "gated Usage never reads history when disabled").toBe(
      0
    );
    expect(directAll[0]?.unsupported, "query() disabled").toContain("disabled");
    expect(directOne.unsupported, "query(name) disabled").toContain("disabled");
    expect(directShare, "share() returns undefined when disabled").toBe(
      undefined
    );
    expect(directBudget, "budget() returns undefined when disabled").toBe(
      undefined
    );
    expect(listedLimits?.unsupported, "listed account limits gated").toContain(
      "disabled"
    );
    expect(listedHistory, "listed account history gated").toBe(undefined);
    await expect(
      usage.query("missing"),
      "unknown account rejects asynchronously"
    ).rejects.toThrow("missing");
    await expect(
      usage.budget("missing"),
      "unknown budget rejects asynchronously"
    ).rejects.toThrow("missing");
    await expect(
      usage.share("missing", "weekly"),
      "unknown share rejects asynchronously"
    ).rejects.toThrow("missing");

    allowed = true;
    const directInFlight = usage.query("claude-code");
    expect(limitReads, "direct query started when re-enabled").toBe(2);
    expect(observedSignal?.aborted, "direct query signal active").toBe(false);
    allowed = false;
    const directBlocked = await usage.query("claude-code");
    expect(
      observedSignal?.aborted,
      "direct in-flight usage query signal aborted when access disabled"
    ).toBe(true);
    expect(directBlocked.unsupported).toContain("disabled");
    releaseLimits?.();
    const directSettled = await directInFlight;
    expect(directSettled.unsupported).toContain("disabled");
    expect(directSettled.identity).toBeUndefined();
    expect(limitReads, "blocked retry triggered no additional read").toBe(2);
  });

  it("keeps a fresh cache intact when an earlier aborted read settles after re-enabling", async () => {
    let allowed = true;
    let calls = 0;
    let releaseFirst: (() => void) | undefined;
    const now = Date.parse("2026-12-01T12:00:00.000Z");

    const account: Account = {
      billing: "allowance",
      history: async () => undefined,
      limits: async () => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { limits: [limitWindow.weekly({ usedPercent: calls * 10 })] };
      },
      name: "claude-code",
    };

    const rawUsage = createUsage({ clock: () => new Date(now) });
    rawUsage.add(account);
    const cache = createProviderUsageCache({
      clock: () => now,
      models: new Models(),
      usage: rawUsage,
      usageAccess: () => allowed,
    });

    const first = cache.read();
    allowed = false;
    await cache.read();
    allowed = true;
    const fresh = await cache.read();
    expect(fresh.accounts[0]?.weekly?.usedPercent, "fresh read cached").toBe(
      20
    );

    releaseFirst?.();
    await first;

    const afterStale = await cache.read();
    expect(calls, "fresh cache was not wiped by stale abort").toBe(2);
    expect(
      afterStale.accounts[0]?.weekly?.usedPercent,
      "cached value kept"
    ).toBe(20);
  });
});

describe("provider usage TUI formatting and dashboard view", () => {
  const sampleReport: ProviderUsageReport = {
    accounts: [
      {
        at: "2026-12-01T12:00:00.000Z",
        billing: "allowance",
        consumption: {
          cachedInputTokens: 420_000,
          cacheWriteTokens: 50_000,
          chargeBasis: "notional",
          chargeUsd: 38.2,
          inputTokens: 1_200_000,
          outputTokens: 180_000,
          reasoningTokens: 45_000,
          since: "2026-11-24T12:00:00.000Z",
          totalTokens: 1_850_000,
        },
        hourly: {
          durationMs: 18_000_000,
          exhausted: false,
          remainingPercent: 58,
          resetsInMs: 8_040_000,
          span: "hourly",
          usedPercent: 42,
        },
        identity: {
          email: "dev@foundry.sh",
          id: "dev@foundry.sh",
          plan: "max",
        },
        modelWindows: [
          {
            durationMs: 604_800_000,
            exhausted: false,
            model: "Opus",
            remainingPercent: 5,
            resetsInMs: 259_200_000,
            span: "weekly",
            usedPercent: 95,
          },
        ],
        name: "claude-code",
        provider: "anthropic",
        spendCap: {
          capUsd: 50,
          exhausted: false,
          remainingUsd: 31.6,
          share: 0.632,
          usedUsd: 18.4,
        },
        weekly: {
          durationMs: 604_800_000,
          exhausted: false,
          remainingPercent: 26,
          resetsInMs: 273_600_000,
          span: "weekly",
          usedPercent: 74,
        },
      },
      {
        at: "2026-12-01T12:00:00.000Z",
        billing: "allowance",
        credits: { exhausted: false, remaining: 120 },
        identity: { id: "acct-codex", plan: "pro" },
        modelWindows: [],
        name: "codex",
        provider: "openai",
        weekly: {
          durationMs: 604_800_000,
          exhausted: true,
          remainingPercent: 0,
          resetsInMs: 432_000_000,
          span: "weekly",
          usedPercent: 100,
        },
      },
    ],
    fetchedAt: Date.parse("2026-12-01T12:00:00.000Z"),
    prices: [
      {
        cachedInputPer1M: 0.3,
        cacheWritePer1M: 3.75,
        inputPer1M: 3,
        label: "Claude Sonnet 4",
        maxInputTokens: 200_000,
        modelId: "claude-sonnet-4",
        outputPer1M: 15,
        provider: "claude-code",
      },
      {
        inputPer1M: 0.25,
        label: "GPT-5 mini",
        maxInputTokens: 272_000,
        modelId: "gpt-5-mini",
        outputPer1M: 2,
        provider: "codex",
      },
    ],
  };

  it("formats account rows, details, durations, tokens, and filtered model prices", () => {
    const [claudeAccount, codexAccount] = sampleReport.accounts;
    if (!(claudeAccount && codexAccount)) {
      throw new Error("expected sample accounts");
    }
    const capturedNow = Date.parse(claudeAccount.at);
    const claudeRow = providerAccountRow(claudeAccount, capturedNow);
    expect(claudeRow.hourly?.label).toBe("42%");
    expect(claudeRow.hourly?.reset).toBe("2h 14m");
    expect(claudeRow.weekly?.label).toBe("74%");
    expect(claudeRow.status).toBe("high");
    expect(claudeRow.spend).toContain("$18.40 / $50.00");

    const oneHourLater = providerAccountRow(
      claudeAccount,
      capturedNow + 3_600_000
    );
    expect(oneHourLater.hourly?.reset).toBe("1h 14m");
    const pastReset = providerAccountRow(
      claudeAccount,
      capturedNow + 10_000_000
    );
    expect(pastReset.hourly?.reset).toBe("now");

    const customExhausted = providerAccountRow({
      at: claudeAccount.at,
      customWindows: [
        {
          durationMs: 43_200_000,
          exhausted: true,
          remainingPercent: 0,
          span: "custom",
          usedPercent: 100,
        },
      ],
      modelWindows: [],
      name: "custom-only",
    });
    expect(customExhausted.status).toBe("exhausted");
    const customDetail = providerAccountDetail({
      at: claudeAccount.at,
      customWindows: [
        {
          durationMs: 43_200_000,
          exhausted: true,
          remainingPercent: 0,
          span: "custom",
          usedPercent: 100,
        },
      ],
      modelWindows: [],
      name: "custom-only",
    });
    expect(customDetail.limits.some((f) => f.key === "Custom")).toBe(true);

    const codexRow = providerAccountRow(codexAccount, capturedNow);
    expect(codexRow.status).toBe("exhausted");
    expect(codexRow.spend).toContain("120 cr");

    const detail = providerAccountDetail(claudeAccount, capturedNow);
    expect(detail.modelWindows[0]?.label).toBe("Opus");
    expect(detail.consumption.some((f) => f.key === "Tokens")).toBe(true);

    expect(formatDurationMs(0)).toBe("now");
    expect(formatAge(1000, 3000)).toBe("just now");
    expect(formatAge(1000, 20_000)).toBe("19s ago");
    expect(formatTokenCount(1_850_000)).toBe("1.9M");
    expect(formatContextWindow(1_000_000)).toBe("1M");

    const filtered = modelPriceRows(sampleReport.prices, "sonnet");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.input).toBe("$3.00");
    expect(filtered[0]?.output).toBe("$15.00");

    const tinyPrice = modelPriceRows([
      {
        cachedInputPer1M: 0.001,
        inputPer1M: 0.005,
        label: "Tiny",
        modelId: "tiny",
        outputPer1M: 0,
        provider: "gateway",
      },
    ]);
    expect(tinyPrice[0]?.cacheRead).toBe("$0.001");
    expect(tinyPrice[0]?.input).toBe("$0.005");
    expect(tinyPrice[0]?.output).toBe("$0");

    const creditDetail = providerAccountDetail({
      at: "2026-12-01T12:00:00.000Z",
      consumption: {
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        chargeBasis: "reported",
        chargeCredits: 25,
        inputTokens: 1000,
        outputTokens: 500,
        reasoningTokens: 0,
        since: "2026-11-24T12:00:00.000Z",
        totalTokens: 1500,
      },
      modelWindows: [],
      name: "credits-acct",
    });
    expect(creditDetail.consumption).toContainEqual({
      key: "Charge",
      value: "25 credits (reported)",
    });
  });

  it("does not retry a failing query in a loop and rechecks when reopening the Usage tab", async () => {
    let attempts = 0;
    const onClose = () => undefined;
    const onProviderUsage = () => {
      attempts += 1;
      return Promise.reject(new Error("daemon unavailable"));
    };
    const ui = await mount(
      <DashboardView
        onClose={onClose}
        onProviderUsage={onProviderUsage}
        snapshot={{
          definitions: [],
          feed: [],
          mode: "live",
          runs: [],
          status: "Ready",
          triggers: [],
          workspace: "demo",
        }}
      />,
      { height: 24, width: 100 }
    );

    await act(async () => {
      ui.mockInput.pressKey("k", { ctrl: true });
    });
    await flush(ui);
    await act(async () => {
      ui.mockInput.typeText("accounts");
    });
    await flush(ui);
    await press(ui, "RETURN");
    const errorFrame = await frameWith(ui, "daemon unavailable");
    expect(errorFrame).toContain("Provider usage query failed");
    await flush(ui);
    expect(attempts, "no auto-retry loop after failure").toBe(1);

    await act(async () => {
      ui.mockInput.pressKey("D", { shift: true });
    });
    await flush(ui);
    await act(async () => {
      ui.mockInput.pressKey("k", { ctrl: true });
    });
    await flush(ui);
    await act(async () => {
      ui.mockInput.typeText("accounts");
    });
    await flush(ui);
    await press(ui, "RETURN");
    await frameWith(ui, "daemon unavailable");
    expect(attempts, "rechecked once on tab reopen").toBe(2);
  });

  it("opens Accounts & limits, shows provider limits & details, switches to Model Prices, and refreshes on r", async () => {
    const calls: boolean[] = [];
    const onClose = () => undefined;
    const onProviderUsage = async (options?: { readonly force?: boolean }) => {
      calls.push(options?.force === true);
      return sampleReport;
    };
    const ui = await mount(
      <DashboardView
        onClose={onClose}
        onProviderUsage={onProviderUsage}
        snapshot={{
          definitions: [],
          feed: [],
          mode: "live",
          runs: [],
          status: "Ready",
          triggers: [],
          workspace: "demo",
        }}
      />,
      { height: 28, width: 120 }
    );

    await act(async () => {
      ui.mockInput.pressKey("k", { ctrl: true });
    });
    await flush(ui);
    await act(async () => {
      ui.mockInput.typeText("accounts");
    });
    await flush(ui);
    await press(ui, "RETURN");
    const accountsFrame = await frameWith(ui, "Provider Accounts & Limits");
    expect(accountsFrame, "shows claude-code row").toContain("claude-code");
    expect(accountsFrame, "shows hourly %").toContain("42%");
    expect(accountsFrame, "shows weekly %").toContain("74%");
    expect(accountsFrame, "shows codex exhausted").toContain("exhausted");
    expect(accountsFrame, "shows per-model window in details").toContain(
      "Opus"
    );
    expect(calls, "initial lazy load").toEqual([false]);

    await press(ui, "j");
    const codexFrame = await frameWith(ui, "Account · codex");
    expect(codexFrame, "shows codex credits").toContain("120 remaining");

    await press(ui, "r");
    await flush(ui);
    expect(calls, "force refresh on r").toEqual([false, true]);

    await act(async () => {
      ui.mockInput.pressTab();
    });
    const pricesFrame = await frameWith(ui, "Model List Prices");
    expect(pricesFrame, "shows claude-sonnet-4 price").toContain(
      "claude-sonnet-4"
    );
    expect(pricesFrame, "shows $15.00 output price").toContain("$15.00");
  });

  it("distinguishes daemon-not-running and loading from no-provider-accounts-configured", async () => {
    const snapshot = {
      definitions: [],
      feed: [],
      mode: "live" as const,
      runs: [],
      status: "Ready",
      triggers: [],
      workspace: "demo",
    };
    const openProviders = async (
      ui: Awaited<ReturnType<typeof mount>>
    ): Promise<void> => {
      await act(async () => {
        ui.mockInput.pressKey("k", { ctrl: true });
      });
      await flush(ui);
      await act(async () => {
        ui.mockInput.typeText("provider accounts");
      });
      await flush(ui);
      await press(ui, "RETURN");
    };

    const onClose = () => undefined;
    const disconnectedUi = await mount(
      <DashboardView onClose={onClose} snapshot={snapshot} />,
      { height: 24, width: 120 }
    );
    await openProviders(disconnectedUi);
    const disconnectedFrame = await frameWith(
      disconnectedUi,
      "Daemon not running"
    );
    expect(
      disconnectedFrame,
      "disconnected state does not claim no accounts configured"
    ).not.toContain("No provider accounts configured");

    let resolveReport: ((report: ProviderUsageReport) => void) | undefined;
    const pendingUsage = () =>
      new Promise<ProviderUsageReport>((resolve) => {
        resolveReport = resolve;
      });
    const loadingUi = await mount(
      <DashboardView
        onClose={onClose}
        onProviderUsage={pendingUsage}
        snapshot={snapshot}
      />,
      { height: 24, width: 120 }
    );
    await openProviders(loadingUi);
    const loadingFrame = await frameWith(
      loadingUi,
      "Loading provider accounts…"
    );
    expect(
      loadingFrame,
      "loading state does not claim no accounts configured"
    ).not.toContain("No provider accounts configured");

    await act(async () => {
      resolveReport?.({
        accounts: [],
        fetchedAt: Date.now(),
        prices: [],
      });
    });
    const emptyFrame = await frameWith(
      loadingUi,
      "No provider accounts configured."
    );
    expect(
      emptyFrame,
      "ready empty state shows live providers title"
    ).toContain("Provider Accounts & Limits · live");
  });
});
