import { appendFile, chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  billingAccount,
  createUsage,
  meteredAccount,
  type Snapshot,
  UsageAccountNotFoundError,
  UsageError,
} from "@foundry/usage";
import {
  createCatalogPricing,
  createModelsDevFeed,
} from "@foundry/usage/pricing";
import {
  balance,
  credits,
  defineProvider,
  type Reading,
  spendCap,
  window,
} from "@foundry/usage/provider";
import { createAnthropic } from "@foundry/usage/providers/anthropic";
import { createOpenAI } from "@foundry/usage/providers/openai";
import { describe, expect, it, vi } from "vitest";

import CODEX_PRO from "./fixtures/codex-pro.json";
import { fakeClaude, liveUsage } from "./helpers/fake-claude";
import { codexSpawn } from "./helpers/fake-codex";
import { fakeFetch } from "./helpers/fetch";
import { tempHome, touch, writeJsonl } from "./helpers/home";
import { MODELS_DEV_PAYLOAD } from "./helpers/setup";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-10-26T20:00:00Z");
const RECENT = new Date(NOW.getTime() - HOUR);

const claudeTurn = (
  id: string,
  session: string,
  usage: Record<string, unknown>,
  timestamp = "2026-10-26T10:00:00Z",
  model = "claude-sonnet-4-5"
) => ({
  message: { id: `msg_${id}`, model, usage },
  requestId: `req_${id}`,
  sessionId: session,
  timestamp,
  type: "assistant",
});

const codexLine = (type: string, at: string, payload: unknown) => ({
  payload,
  timestamp: at,
  type,
});

const tokens = (input: number, cached: number, output: number) => ({
  cached_input_tokens: cached,
  input_tokens: input,
  output_tokens: output,
  reasoning_output_tokens: 0,
});

const tokenCount = (at: string, last: unknown, total: unknown) =>
  codexLine("event_msg", at, {
    info: { last_token_usage: last, total_token_usage: total },
    type: "token_count",
  });

const writeClaudeHistory = async (home: string) => {
  const projects = join(home, ".claude", "projects");
  const big = claudeTurn("a1", "s1", {
    cache_creation_input_tokens: 400_000,
    cache_read_input_tokens: 2_000_000,
    input_tokens: 1_000_000,
    output_tokens: 100_000,
    output_tokens_details: { thinking_tokens: 20_000 },
  });
  const main = join(projects, "-repo", "s1.jsonl");
  await writeJsonl(main, [
    { message: { content: "hi" }, type: "user" },
    big,
    big,
    claudeTurn("old", "s1", { input_tokens: 9 }, "2026-10-21T00:00:00Z"),
    claudeTurn("syn", "s1", { input_tokens: 9 }, undefined, "<synthetic>"),
  ]);
  await appendFile(main, '{"usage": not json\n');
  await writeJsonl(
    join(projects, "-repo", "s1", "subagents", "agent-a.jsonl"),
    [claudeTurn("a2", "s1", { input_tokens: 200_000, output_tokens: 0 })],
    RECENT
  );
  await writeJsonl(
    join(projects, "-other", "s2.jsonl"),
    [
      claudeTurn("b1", "s2", {
        output_tokens: 1_000_000,
        output_tokens_details: { thinking_tokens: 1_500_000 },
      }),
    ],
    RECENT
  );
  await writeJsonl(
    join(projects, "-repo", "stale.jsonl"),
    [claudeTurn("stale", "s3", { input_tokens: 1_000_000 })],
    new Date("2026-10-01T00:00:00Z")
  );
  const { utimes } = await import("node:fs/promises");
  await utimes(main, RECENT, RECENT);

  await writeJsonl(
    join(home, ".claude-work", "projects", "-w", "w1.jsonl"),
    [
      claudeTurn("w1", "w1", {
        input_tokens: 1000,
        output_tokens: 10,
        speed: "fast",
      }),
      claudeTurn(
        "w2",
        "w1",
        { input_tokens: 500, output_tokens: 5 },
        undefined,
        "claude-mystery-9"
      ),
    ],
    RECENT
  );
  await writeJsonl(
    join(home, ".claude-api", "projects", "-a", "a1.jsonl"),
    [claudeTurn("k1", "k1", { input_tokens: 1_000_000, output_tokens: 0 })],
    RECENT
  );
};

const writeCodexHistory = async (home: string) => {
  const rollout = [
    codexLine("session_meta", "2026-10-26T18:00:00Z", { id: "a" }),
    codexLine("turn_context", "2026-10-26T18:00:01Z", { model: "gpt-5.5" }),
    tokenCount(
      "2026-10-26T18:00:02Z",
      tokens(300_000, 100_000, 10_000),
      tokens(300_000, 100_000, 10_000)
    ),
    tokenCount(
      "2026-10-26T18:00:03Z",
      tokens(1000, 0, 100),
      tokens(301_000, 100_000, 10_100)
    ),
  ];
  await writeJsonl(
    join(home, ".codex", "sessions", "2026", "10", "26", "rollout-a.jsonl"),
    rollout,
    RECENT
  );
  await writeJsonl(
    join(home, ".codex", "archived_sessions", "rollout-a.jsonl"),
    rollout,
    RECENT
  );
};

const plusRateLimits = {
  rateLimits: {
    credits: { balance: "0", unlimited: true },
    planType: "plus",
    primary: {
      resetsAt: NOW.getTime() + 2 * HOUR,
      usedPercent: 30,
      windowDurationMins: 300,
    },
    secondary: {
      resetsAt: (NOW.getTime() + 3 * DAY) / 1000,
      usedPercent: 60,
      windowDurationMins: 10_080,
    },
  },
};

const ledgerLimits: Record<string, Reading> = {
  basic: {
    identity: { id: "ledger-basic" },
    limits: [
      window.monthly({ usedPercent: 10 }),
      window.custom({ duration: DAY, model: "bulk", usedPercent: 120 }),
      balance({ remaining: 25 }),
      credits({
        expiresAt: new Date(NOW.getTime() + 30 * DAY),
        remaining: 300,
      }),
    ],
  },
  credits: { limits: [credits({ remaining: 0 })] },
  empty: { limits: [] },
  metered: { limits: [spendCap({ cap: 50, used: 10 })] },
  prepaid: { limits: [balance({ remaining: -3 })] },
};

const byName = (snapshots: readonly Snapshot[], name: string) =>
  snapshots.find((snapshot) => snapshot.name === name);

describe("usage across every billing model", () => {
  it("records, prices, limits, and totals work across providers as spend accumulates", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "claude"), "");
    await chmod(join(bin, "claude"), 0o755);
    await writeClaudeHistory(home);
    await writeCodexHistory(home);

    let now = NOW;
    const clock = () => now;
    const pricesPublished = Promise.withResolvers<void>();
    const answers = [
      async () => new Response("unavailable", { status: 503 }),
      async () => {
        await pricesPublished.promise;
        return Response.json(MODELS_DEV_PAYLOAD);
      },
    ];
    const feed = createModelsDevFeed({
      fetch: fakeFetch(
        () => answers.shift()?.() ?? Promise.reject(new Error("offline"))
      ),
      retryFirstMs: 5,
      url: "https://models.test/catalog.json",
    });
    const claude = fakeClaude((options) =>
      options.env?.CLAUDE_CONFIG_DIR === join(home, ".claude-work")
        ? {
            usage: liveUsage({
              spend: {
                enabled: true,
                limit: { amount_minor: 40_000, currency: "USD", exponent: 2 },
                used: { amount_minor: 1250, currency: "USD", exponent: 2 },
              },
            }),
          }
        : {}
    );
    const codex = codexSpawn((codexHome) =>
      codexHome === join(home, ".codex-plus")
        ? {
            "account/rateLimits/read": plusRateLimits,
            "account/read": {
              account: {
                email: "plus@example.com",
                planType: "plus",
                type: "chatgpt",
              },
            },
          }
        : {
            "account/rateLimits/read": CODEX_PRO.rateLimits,
            "account/read": CODEX_PRO.account,
          }
    );
    const env = {
      ANTHROPIC_API_KEY: "sk-ant-leaked",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-leaked",
      HOME: home,
      OPENAI_API_KEY: "sk-openai-leaked",
      PATH: bin,
    };
    const anthropic = createAnthropic({ env, home, query: claude.query });
    const openai = createOpenAI({ env, home, spawn: codex.spawn });
    const ledger = defineProvider({
      credential: ({ tier = "basic" }: { readonly tier?: string }) => tier,
      id: "ledger",
      limits: async (tier) => ledgerLimits[tier] ?? { limits: [] },
    });
    let spend = {
      reportedThrough: RECENT,
      resetsAt: new Date("2026-11-01T00:00:00Z"),
      spent: 0,
      startsAt: new Date("2026-10-01T00:00:00Z"),
    };

    const usage = createUsage({
      billingTimeoutMs: 1000,
      catalog: feed.current,
      clock,
      concurrency: 3,
    });
    usage.use(anthropic);
    usage.use(openai);
    usage.use(ledger);

    const found = await usage.initialize();
    expect(
      found.map((account) => [account.name, account.provider?.id]),
      "initialize finds signed-in logins"
    ).toEqual([
      ["anthropic", "anthropic"],
      ["openai", "openai"],
    ]);
    expect(await usage.initialize(), "initialize again").toEqual(found);

    await expect(feed.loaded, "feed first load fails").resolves.toBeUndefined();
    const unpriced = await usage.query("anthropic");
    expect(unpriced.consumption?.total, "history before prices").toEqual({
      cachedInputTokens: 2_000_000,
      cacheWriteTokens: 400_000,
      inputTokens: 1_200_000,
      outputTokens: 1_100_000,
      reasoningTokens: 1_520_000,
    });
    expect(unpriced.consumption?.charge, "no charge before prices").toBe(
      undefined
    );
    pricesPublished.resolve();
    await vi.waitFor(() => {
      expect(feed.current(), "feed recovers on retry").toBeDefined();
    });

    usage.add(
      anthropic({
        binPath: "/opt/claude-work",
        configDir: "~/.claude-work",
        name: "work",
      })
    );
    usage.add(
      anthropic({
        auth: "env",
        configDir: "~/.claude-api",
        env: { ANTHROPIC_API_KEY: "sk-ant", HOME: home },
        name: "claude-api",
      })
    );
    usage.add(openai({ configDir: "~/.codex-plus", name: "codex-plus" }));
    usage.add(
      openai({
        auth: "env",
        configDir: "~/.codex-api",
        env: { HOME: home, OPENAI_API_KEY: "sk-openai" },
        name: "codex-api",
      })
    );
    usage.add(ledger());
    for (const tier of ["prepaid", "credits", "metered", "empty"]) {
      usage.add(ledger({ name: `ledger-${tier}`, tier }));
    }
    usage.add(
      meteredAccount({
        billing: "prepaid",
        name: "vercel",
        unsupported: "Vercel reports no limits.",
      })
    );
    usage.add({
      billing: {
        cap: 100,
        readSpend: (options) => {
          expect(options?.signal, "readSpend can be cancelled").toBeInstanceOf(
            AbortSignal
          );
          return spend;
        },
      },
      name: "team",
    });
    expect(
      usage.list().map((account) => account.name),
      "accounts added"
    ).toEqual([
      "anthropic",
      "openai",
      "work",
      "claude-api",
      "codex-plus",
      "codex-api",
      "ledger",
      "ledger-prepaid",
      "ledger-credits",
      "ledger-metered",
      "ledger-empty",
      "vercel",
      "team",
    ]);

    const all = await usage.query();
    expect(
      all.map((snapshot) => [snapshot.name, snapshot.billing]),
      "billing of every account"
    ).toEqual([
      ["anthropic", "allowance"],
      ["openai", "allowance"],
      ["work", "allowance"],
      ["claude-api", "metered"],
      ["codex-plus", "allowance"],
      ["codex-api", "metered"],
      ["ledger", "allowance"],
      ["ledger-prepaid", "prepaid"],
      ["ledger-credits", "credits"],
      ["ledger-metered", "metered"],
      ["ledger-empty", undefined],
      ["vercel", "prepaid"],
      ["team", "metered"],
    ]);
    expect(
      all.filter((snapshot) => snapshot.failed || snapshot.consumptionFailed),
      "no read failed"
    ).toEqual([]);

    const claudeDefault = byName(all, "anthropic");
    expect(claudeDefault, "claude login").toMatchObject({
      at: NOW,
      details: {
        anthropic: {
          extraUsage: { disabledReason: "out_of_credits", enabled: false },
        },
      },
      hourly: {
        exhausted: false,
        headroom: { remaining: 94, share: 0.94, unit: "percent" },
        resetsIn: 2 * HOUR + 193,
        usedPercent: 6,
      },
      identity: {
        email: "user@example.com",
        id: "user@example.com",
        plan: "max",
      },
      provider: "anthropic",
      weekly: { span: "weekly", usedPercent: 46 },
    });
    expect(
      claudeDefault?.limits.map((limit) =>
        limit.kind === "window" ? [limit.span, limit.model] : [limit.kind]
      ),
      "claude limits"
    ).toEqual([
      ["hourly", undefined],
      ["weekly", undefined],
      ["weekly", "Fable"],
    ]);
    expect(claudeDefault?.consumption, "claude history").toMatchObject({
      charge: { basis: "notional" },
      since: new Date("2026-10-22T08:00:00.193Z"),
    });
    expect(
      claudeDefault?.consumption?.bySession.map((entry) => [
        entry.session,
        entry.model,
        entry.charge?.amount.amount,
      ]),
      "claude sessions priced"
    ).toEqual([
      ["s2", "claude-sonnet-4-5", expect.closeTo(22.5, 9)],
      ["s1", "claude-sonnet-4-5", expect.closeTo(7.2, 9)],
    ]);
    expect(claudeDefault?.consumption?.charge?.amount, "claude total").toEqual({
      amount: expect.closeTo(29.7, 9),
      unit: "usd",
    });
    const [defaultSession] = claude.sessions;
    expect(defaultSession?.options, "claude runs quiet").toMatchObject({
      allowedTools: [],
      cwd: home,
      env: {
        CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
        CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        HOME: home,
        OPENAI_API_KEY: "sk-openai-leaked",
        PATH: bin,
      },
      mcpServers: {},
      pathToClaudeCodeExecutable: join(bin, "claude"),
      permissionMode: "dontAsk",
      persistSession: false,
      settingSources: [],
      settings: { disableAllHooks: true },
      strictMcpConfig: true,
      tools: [],
    });
    expect(
      Object.keys(defaultSession?.options.env ?? {}),
      "claude login drops foreign auth"
    ).not.toContain("ANTHROPIC_API_KEY");
    expect(
      claude.sessions.every(
        (session) =>
          session.closed && session.options.abortController?.signal.aborted
      ),
      "every claude session closed"
    ).toBe(true);

    const work = byName(all, "work");
    expect(work?.spendCap, "work extra usage").toMatchObject({
      cap: { amount: 400, unit: "usd" },
      used: { amount: 12.5, unit: "usd" },
    });
    expect(
      work?.consumption?.bySession.map((entry) => [
        entry.model,
        entry.quantities,
        entry.charge,
      ]),
      "fast and unlisted work go unpriced"
    ).toEqual([
      ["claude-sonnet-4-5", { inputTokens: 1000, outputTokens: 10 }, undefined],
      ["claude-mystery-9", { inputTokens: 500, outputTokens: 5 }, undefined],
    ]);
    expect(work?.consumption?.charge, "work total unpriced").toBe(undefined);
    expect(
      claude.sessions.map((session) => [
        session.options.env?.CLAUDE_CONFIG_DIR,
        session.options.pathToClaudeCodeExecutable,
      ]),
      "claude logins routed"
    ).toEqual(
      expect.arrayContaining([[join(home, ".claude-work"), "/opt/claude-work"]])
    );

    expect(byName(all, "claude-api"), "claude api key").toMatchObject({
      billing: "metered",
      consumption: {
        charge: { amount: { amount: 3, unit: "usd" }, basis: "priced" },
      },
      limits: [],
      unsupported:
        "This Claude Code instance uses an API key, which has no plan limits.",
    });
    expect(
      claude.sessions.map((session) => session.options.env?.CLAUDE_CONFIG_DIR),
      "api key never starts claude"
    ).not.toContain(join(home, ".claude-api"));

    const codexDefault = byName(all, "openai");
    expect(codexDefault, "codex login").toMatchObject({
      credits: {
        exhausted: false,
        headroom: { remaining: 57_812.782_562_5, unit: "credits" },
      },
      details: {
        openai: {
          resetCredits: {
            available: 2,
            nextExpiresAt: new Date("2026-10-29T18:53:07Z"),
          },
        },
      },
      identity: { email: "user@example.com", id: "workspace-1", plan: "pro" },
      weekly: {
        resetsAt: new Date("2026-11-02T15:42:36Z"),
        usedPercent: 25,
      },
    });
    expect(codexDefault?.hourly, "pro has no hourly").toBe(undefined);
    expect(codexDefault?.consumption, "codex history").toMatchObject({
      bySession: [
        {
          model: "gpt-5.5",
          quantities: {
            cachedInputTokens: 100_000,
            inputTokens: 201_000,
            outputTokens: 10_100,
          },
          session: "a",
        },
      ],
      charge: {
        amount: { amount: expect.closeTo(2.508, 9) },
        basis: "notional",
      },
      since: new Date("2026-10-26T15:42:36Z"),
    });

    expect(byName(all, "codex-plus"), "codex plus").toMatchObject({
      consumption: { bySession: [], since: new Date("2026-10-22T20:00:00Z") },
      hourly: { resetsAt: new Date("2026-10-26T22:00:00Z"), usedPercent: 30 },
      identity: {
        email: "plus@example.com",
        id: "plus@example.com",
        plan: "plus",
      },
      weekly: { usedPercent: 60 },
    });
    expect(byName(all, "codex-plus")?.credits, "unlimited credits").toBe(
      undefined
    );
    expect(byName(all, "codex-api"), "codex api key").toMatchObject({
      limits: [],
      unsupported:
        "This Codex instance uses an API key, which has no plan limits.",
    });
    expect(
      codex.children.map(({ command, env: childEnv }) => [command, childEnv]),
      "codex logins routed without foreign auth"
    ).toEqual([
      [
        "codex",
        {
          ANTHROPIC_API_KEY: "sk-ant-leaked",
          CLAUDE_CODE_OAUTH_TOKEN: "oauth-leaked",
          CODEX_HOME: join(home, ".codex"),
          HOME: home,
          PATH: bin,
        },
      ],
      [
        "codex",
        {
          ANTHROPIC_API_KEY: "sk-ant-leaked",
          CLAUDE_CODE_OAUTH_TOKEN: "oauth-leaked",
          CODEX_HOME: join(home, ".codex-plus"),
          HOME: home,
          PATH: bin,
        },
      ],
    ]);
    expect(
      codex.children.every(({ child }) => child.killed),
      "codex servers stopped"
    ).toBe(true);

    const ledgerSnapshot = byName(all, "ledger");
    expect(ledgerSnapshot, "ledger").toMatchObject({
      balance: { headroom: { remaining: 25, unit: "usd" } },
      credits: { exhausted: false, remaining: 300 },
      identity: { id: "ledger-basic" },
      monthly: { headroom: { share: 0.9 } },
    });
    expect(ledgerSnapshot?.consumption, "no history to read").toBe(undefined);
    expect(ledgerSnapshot?.credits?.resetsIn, "credits never reset").toBe(
      undefined
    );
    expect(
      ledgerSnapshot?.limits[1],
      "model-scoped custom window"
    ).toMatchObject({
      duration: DAY,
      exhausted: true,
      model: "bulk",
      span: "custom",
      usedPercent: 100,
    });
    expect(byName(all, "ledger-prepaid")?.balance, "overdrawn").toMatchObject({
      exhausted: true,
      headroom: { remaining: 0 },
    });
    expect(
      byName(all, "ledger-credits")?.credits?.exhausted,
      "no credits"
    ).toBe(true);
    expect(byName(all, "vercel"), "prepaid key").toMatchObject({
      limits: [],
      unsupported: "Vercel reports no limits.",
    });
    expect(byName(all, "team"), "team before spend").toMatchObject({
      spendCap: { exhausted: false, headroom: { remaining: 100, share: 1 } },
    });
    expect(byName(all, "team"), "team has no provider").not.toHaveProperty(
      "provider"
    );

    expect(await usage.share("anthropic"), "claude weekly share").toBe(0.54);
    expect(
      await usage.share("anthropic", "hourly"),
      "claude hourly share"
    ).toBe(0.94);
    expect(await usage.share("openai"), "codex weekly share").toBe(0.75);
    expect(await usage.share("codex-plus", "hourly"), "plus hourly").toBe(0.7);
    expect(await usage.share("ledger", "monthly"), "ledger monthly").toBe(0.9);
    expect(await usage.share("ledger"), "no weekly window").toBe(undefined);
    expect(await usage.budget("anthropic"), "allowance has no budget").toBe(
      undefined
    );
    expect(await usage.budget("work"), "work budget").toEqual({
      asOf: NOW,
      cap: 400,
      currency: "USD",
      remaining: 387.5,
      share: 0.968_75,
      spent: 12.5,
    });

    const charged = all.reduce(
      (sum, snapshot) =>
        sum + (snapshot.consumption?.charge?.amount.amount ?? 0),
      0
    );
    expect(charged, "spend recorded across providers").toBeCloseTo(35.208, 9);
    spend = { ...spend, spent: charged };
    expect(await usage.budget("team"), "team after spend").toEqual({
      asOf: NOW,
      cap: 100,
      currency: "USD",
      remaining: expect.closeTo(64.792, 9),
      reportedThrough: RECENT,
      resetsAt: new Date("2026-11-01T00:00:00Z"),
      share: expect.closeTo(0.647_92, 9),
      spent: expect.closeTo(35.208, 9),
      startsAt: new Date("2026-10-01T00:00:00Z"),
    });

    spend = { ...spend, spent: charged + 70 };
    expect(await usage.budget("team"), "team over its cap").toMatchObject({
      remaining: 0,
      share: 0,
      spent: expect.closeTo(105.208, 9),
    });
    expect(
      (await usage.query("team")).spendCap?.exhausted,
      "team exhausted"
    ).toBe(true);

    now = new Date("2026-11-01T00:00:00Z");
    expect(await usage.budget("team"), "period over").toBe(undefined);
    expect((await usage.query("team")).limits, "stale period").toEqual([]);
    spend = {
      reportedThrough: now,
      resetsAt: new Date("2026-12-01T00:00:00Z"),
      spent: 0,
      startsAt: now,
    };
    expect(await usage.budget("team"), "new period").toMatchObject({
      remaining: 100,
      share: 1,
      spent: 0,
    });
    now = NOW;

    const recent = await usage.query({ provider: "openai", since: "1d" });
    expect(
      recent.map((snapshot) => [snapshot.name, snapshot.consumption?.since]),
      "openai accounts since a day"
    ).toEqual([
      ["openai", new Date(NOW.getTime() - DAY)],
      ["codex-plus", new Date(NOW.getTime() - DAY)],
      ["codex-api", new Date(NOW.getTime() - DAY)],
    ]);
    const exact = new Date("2026-10-26T18:00:02Z");
    expect(
      (await usage.query("openai", { since: exact })).consumption?.total,
      "since a date"
    ).toEqual({
      cachedInputTokens: 100_000,
      inputTokens: 201_000,
      outputTokens: 10_100,
    });
    expect(
      (await usage.query("anthropic", { history: false })).consumption,
      "limits only"
    ).toBe(undefined);

    usage.setAccounts(
      usage.list().filter((account) => account.provider?.id !== "ledger")
    );
    expect(usage.has("ledger"), "ledger reconciled away").toBe(false);
    expect(usage.remove("vercel"), "remove").toBe(true);
    expect(usage.remove("vercel"), "remove again").toBe(false);
    expect(
      usage.list().map((account) => account.name),
      "accounts left"
    ).toEqual([
      "anthropic",
      "openai",
      "work",
      "claude-api",
      "codex-plus",
      "codex-api",
      "team",
    ]);
    expect(
      JSON.stringify(usage.list()),
      "accounts carry no credential"
    ).not.toContain("sk-");
    feed.dispose();
    feed.dispose();
  });
});

describe("usage scenarios", () => {
  it("refuses what it cannot do, naming the account, option, or value", async () => {
    const usage = createUsage();
    const provider = defineProvider({
      credential: () => null,
      id: "fake",
      limits: async () => ({ limits: [] }),
    });
    usage.use(provider);
    expect(usage.add(provider()), "add names the account").toBe("fake");
    const refusals: [string, () => unknown, string][] = [
      [
        "zero concurrency",
        () => createUsage({ concurrency: 0 }),
        "`concurrency`",
      ],
      [
        "fractional concurrency",
        () => createUsage({ concurrency: 1.5 }),
        "`concurrency`",
      ],
      [
        "zero timeout",
        () => createUsage({ billingTimeoutMs: 0 }),
        "`billingTimeoutMs`",
      ],
      [
        "NaN timeout",
        () => createUsage({ billingTimeoutMs: Number.NaN }),
        "`billingTimeoutMs`",
      ],
      [
        "taken name",
        () => usage.add(provider()),
        'A usage account named "fake" is added.',
      ],
      [
        "taken provider",
        () => usage.use(provider),
        'A usage provider "fake" is registered.',
      ],
      [
        "duplicate names",
        () =>
          usage.setAccounts([provider({ name: "a" }), provider({ name: "a" })]),
        'Duplicate usage account name "a".',
      ],
      [
        "negative cap",
        () =>
          usage.add({
            billing: { cap: -1, readSpend: () => undefined },
            name: "b",
          }),
        'Billing for "b" requires a nonnegative USD cap.',
      ],
      [
        "infinite cap",
        () =>
          billingAccount({
            billing: {
              cap: Number.POSITIVE_INFINITY,
              readSpend: () => undefined,
            },
            name: "b",
          }),
        "nonnegative USD cap",
      ],
      [
        "no readSpend",
        () =>
          usage.add({
            billing: {
              cap: 1,
              readSpend: "soon" as unknown as () => undefined,
            },
            name: "b",
          }),
        'Billing for "b" requires a readSpend function.',
      ],
    ];
    for (const [stage, act, message] of refusals) {
      expect(act, stage).toThrow(message);
    }
    expect(
      usage.list().map((account) => account.name),
      "nothing changed"
    ).toEqual(["fake"]);

    const emptyUsage = createUsage();
    const missingEmpty =
      'No usage account named "nobody" is added (no usage accounts are currently registered).';
    for (const [stage, act] of [
      ["query unknown (empty)", () => emptyUsage.query("nobody")],
      ["budget unknown (empty)", () => emptyUsage.budget("nobody")],
      ["share unknown (empty)", () => emptyUsage.share("nobody")],
    ] as const) {
      const error = await act().catch((thrown: unknown) => thrown);
      expect(error, stage).toBeInstanceOf(UsageError);
      expect(error, stage).toBeInstanceOf(UsageAccountNotFoundError);
      expect(error, stage).toMatchObject({
        account: "nobody",
        code: "account_not_found",
        message: missingEmpty,
        registeredAccounts: [],
      });
    }

    const missing =
      'No usage account named "nobody" is added. Registered accounts: fake.';
    for (const [stage, act] of [
      ["query unknown", () => usage.query("nobody")],
      ["budget unknown", () => usage.budget("nobody")],
      ["share unknown", () => usage.share("nobody")],
    ] as const) {
      const error = await act().catch((thrown: unknown) => thrown);
      expect(error, stage).toBeInstanceOf(UsageError);
      expect(error, stage).toBeInstanceOf(UsageAccountNotFoundError);
      expect(error, stage).toMatchObject({
        account: "nobody",
        code: "account_not_found",
        message: missing,
        registeredAccounts: ["fake"],
      });
    }
    await expect(
      usage.query({ since: "soon" as "7d" }),
      "bad since"
    ).rejects.toThrow('Cannot read "soon" as a duration, such as "7d".');
  });

  it("reads no budget from a spend reading it cannot trust, and fails one that never answers", async () => {
    const usage = createUsage({ billingTimeoutMs: 20, clock: () => NOW });
    const later = new Date(NOW.getTime() + DAY);
    const earlier = new Date(NOW.getTime() - DAY);
    const reported = defineProvider({
      credential: ({ cap }: { readonly cap: Reading["limits"][number] }) => cap,
      id: "reported",
      limits: async (cap) => ({
        limits: [window.weekly({ usedPercent: 5 }), cap],
      }),
    });
    const untrusted: [string, Parameters<typeof reported>[0]][] = [
      ["reset passed", { cap: spendCap({ cap: 10, resetsAt: NOW, used: 1 }) }],
      ["not started", { cap: spendCap({ cap: 10, startsAt: later, used: 1 }) }],
      [
        "infinite cap",
        { cap: spendCap({ cap: Number.POSITIVE_INFINITY, used: 1 }) },
      ],
      ["unknown spend", { cap: spendCap({ cap: 10, used: Number.NaN }) }],
      ["negative cap", { cap: spendCap({ cap: -5, used: 1 }) }],
      ["no cap", { cap: window.hourly({ hours: 5, usedPercent: 1 }) }],
    ];
    for (const [name, options] of untrusted) {
      usage.add(reported({ ...options, name }));
      expect(await usage.budget(name), name).toBe(undefined);
    }
    usage.add(
      reported({ cap: spendCap({ cap: 0, used: 0 }), name: "zero cap" })
    );
    expect(await usage.budget("zero cap"), "zero cap").toMatchObject({
      remaining: 0,
      share: 0,
    });

    const readings: [string, unknown][] = [
      ["nothing reported", undefined],
      [
        "unknown spend",
        { resetsAt: later, spent: Number.NaN, startsAt: earlier },
      ],
      ["future period", { resetsAt: later, spent: 1, startsAt: later }],
      [
        "reported before the period",
        {
          reportedThrough: new Date(earlier.getTime() - 1),
          resetsAt: later,
          spent: 1,
          startsAt: earlier,
        },
      ],
    ];
    for (const [name, reading] of readings) {
      usage.add({
        billing: { cap: 10, readSpend: async () => reading as never },
        name: `billing ${name}`,
      });
      expect(await usage.budget(`billing ${name}`), name).toBe(undefined);
    }

    usage.add({
      billing: { cap: 10, readSpend: () => new Promise(() => undefined) },
      name: "hung",
    });
    expect((await usage.query("hung")).failed, "hung billing").toBe(
      "The operation was aborted due to timeout"
    );
    usage.add({
      billing: {
        cap: 10,
        readSpend: () => {
          throw new Error("billing API refused the key");
        },
      },
      name: "refused",
    });
    expect((await usage.query("refused")).failed, "refused billing").toBe(
      "billing API refused the key"
    );
    await expect(usage.budget("refused"), "budget of refused").rejects.toThrow(
      "billing API refused the key"
    );
    await expect(usage.share("refused"), "share of refused").rejects.toThrow(
      "billing API refused the key"
    );
  });

  it("stops reading when the caller aborts, before or during a read", async () => {
    const usage = createUsage({ clock: () => NOW });
    const slow = defineProvider({
      credential: () => null,
      id: "slow",
      limits: async (_credential, options) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        options?.signal?.throwIfAborted();
        return {
          limits: [
            spendCap({ cap: 10, used: 1 }),
            window.weekly({ usedPercent: 5 }),
          ],
        };
      },
    });
    usage.add(slow());
    usage.add({
      billing: { cap: 10, readSpend: () => new Promise(() => undefined) },
      name: "hung",
    });
    const aborted = AbortSignal.abort(new Error("caller left"));
    const reads: [string, () => Promise<unknown>][] = [
      ["query one", () => usage.query("slow", { signal: aborted })],
      ["query all", () => usage.query({ signal: aborted })],
      ["budget", () => usage.budget("slow", { signal: aborted })],
      ["share", () => usage.share("slow", "weekly", { signal: aborted })],
    ];
    for (const [stage, read] of reads) {
      await expect(read(), stage).rejects.toThrow("caller left");
    }

    expect(
      await usage.query("slow", {
        history: false,
        signal: new AbortController().signal,
      }),
      "unaborted read"
    ).toMatchObject({ name: "slow" });
    for (const [stage, start] of [
      [
        "query mid-flight",
        (signal: AbortSignal) => usage.query("slow", { signal }),
      ],
      [
        "budget mid-flight",
        (signal: AbortSignal) => usage.budget("slow", { signal }),
      ],
      [
        "share mid-flight",
        (signal: AbortSignal) => usage.share("slow", "weekly", { signal }),
      ],
      [
        "billing mid-flight",
        (signal: AbortSignal) => usage.budget("hung", { signal }),
      ],
      [
        "every account mid-flight",
        (signal: AbortSignal) => usage.query({ signal }),
      ],
    ] as const) {
      const controller = new AbortController();
      const pending = start(controller.signal);
      controller.abort(new Error("left mid-flight"));
      await expect(pending, stage).rejects.toThrow("left mid-flight");
    }
  });

  it("prices only what a models.dev catalog publishes for the vendor that serves it", () => {
    const pricing = createCatalogPricing({
      "anthropic/claude-sonnet-4-5": { cost: { input: 3, output: 15 } },
      "google/gemini-3-pro": {
        cost: {
          input: 2,
          output: 12,
          tiers: [
            { input: 4, output: 18, tier: { size: 200_000, type: "context" } },
          ],
        },
      },
      lonely: { cost: { input: 1, output: 1 } },
      "openrouter/claude-sonnet-4-5": { cost: { input: 4, output: 20 } },
      "unpriced/model": {},
    });
    const cases: [
      string,
      Parameters<typeof pricing.price>[0],
      number | undefined,
    ][] = [
      [
        "vendor path",
        { modelId: "claude-sonnet-4-5", vendor: "anthropic" },
        18,
      ],
      ["full path", { modelId: "openrouter/claude_sonnet.4.5" }, 24],
      ["a key with no vendor", { modelId: "lonely" }, undefined],
      ["ambiguous bare id", { modelId: "claude-sonnet-4-5" }, undefined],
      ["unique bare id", { modelId: "gemini-3-pro" }, 22],
      ["no cost", { modelId: "unpriced/model" }, undefined],
      ["unknown", { modelId: "nobody/knows", vendor: "x" }, undefined],
    ];
    for (const [stage, model, total] of cases) {
      expect(
        pricing.price(model, {
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
        })?.total,
        stage
      ).toBe(total);
    }
    expect(
      pricing.price(
        { modelId: "gemini-3-pro" },
        { inputTokens: 300_000, outputTokens: 100_000 }
      ),
      "long context tier"
    ).toEqual({
      cacheRead: 0,
      cacheWrite: 0,
      input: 1.2,
      output: 1.8,
      reasoning: 0,
      total: 3,
    });
    expect(
      pricing.rates({ modelId: "gemini-3-pro" }),
      "tiers as brackets"
    ).toEqual({
      input: 2,
      inputTiers: [
        { costPer1M: 2, maxTokens: 200_000, minTokens: 0 },
        { costPer1M: 4, minTokens: 200_000 },
      ],
      output: 12,
      outputTiers: [
        { costPer1M: 12, maxTokens: 200_000, minTokens: 0 },
        { costPer1M: 18, minTokens: 200_000 },
      ],
    });
    expect(
      createCatalogPricing(() => undefined).rates({ modelId: "x" }),
      "no catalog"
    ).toBe(undefined);
  });

  it("loads and reads usage when the optional Claude Agent SDK is not installed", async () => {
    vi.resetModules();
    vi.doMock("@anthropic-ai/claude-agent-sdk", () => {
      throw new Error("Cannot find package '@anthropic-ai/claude-agent-sdk'");
    });
    try {
      const root = await import("@foundry/usage");
      const provider = await import("@foundry/usage/providers/anthropic");
      const home = await tempHome();
      await touch(join(home, ".claude.json"));
      await writeJsonl(join(home, ".claude", "projects", "-repo", "s.jsonl"), [
        claudeTurn(
          "n1",
          "s",
          { input_tokens: 10, output_tokens: 1 },
          new Date().toISOString()
        ),
      ]);
      const usage = root.createUsage();
      usage.use(
        provider.createAnthropic({ env: { HOME: home, PATH: "" }, home })
      );
      expect(
        (await usage.initialize()).map((account) => account.name),
        "login found"
      ).toEqual(["anthropic"]);
      const snapshot = await usage.query("anthropic");
      expect(snapshot.failed, "limits need the SDK").toEqual(
        expect.any(String)
      );
      expect(snapshot.limits, "no limits without the SDK").toEqual([]);
      expect(snapshot.consumption?.total, "history needs no SDK").toEqual({
        inputTokens: 10,
        outputTokens: 1,
      });
    } finally {
      vi.doUnmock("@anthropic-ai/claude-agent-sdk");
      vi.resetModules();
    }
  });
});
