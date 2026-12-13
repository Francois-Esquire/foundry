import { chmod } from "node:fs/promises";
import { join } from "node:path";

import { createUsage } from "@foundry/usage";
import {
  createAnthropic,
  decodeAnthropicOAuthUsage,
  detectAnthropicEnvBilling,
  readAnthropicOAuthUsage,
} from "@foundry/usage/providers/anthropic";
import { describe, expect, it, vi } from "vitest";

import {
  type ClaudeScript,
  fakeClaude,
  HANG,
  liveUsage,
} from "./helpers/fake-claude";
import { tempHome, touch, writeJsonl } from "./helpers/home";
import { TEST_CATALOG } from "./helpers/setup";

const HOUR = 3_600_000;

const usd = (amount_minor: number, currency = "USD") => ({
  amount_minor,
  currency,
  exponent: 2,
});

const scripted = async () => {
  const home = await tempHome();
  let next: ClaudeScript = {};
  const claude = fakeClaude((options) => {
    options.stderr?.("Claude Code warming up");
    return next;
  });
  const provider = createAnthropic({
    env: { HOME: home, PATH: "" },
    home,
    initTimeoutMs: 50,
    query: claude.query,
    usageTimeoutMs: 50,
  });
  const read = (script: ClaudeScript) => {
    next = script;
    return provider().limits();
  };
  return { claude, home, provider, read };
};

describe("a Claude login", () => {
  it("reads every shape of limits Claude Code reports", async () => {
    const { claude, read } = await scripted();

    expect(await read({}), "the live Max response").toEqual({
      details: {
        anthropic: {
          extraUsage: { disabledReason: "out_of_credits", enabled: false },
        },
      },
      identity: {
        email: "user@example.com",
        id: "user@example.com",
        plan: "max",
      },
      limits: [
        {
          duration: 5 * HOUR,
          kind: "window",
          resetsAt: new Date("2026-10-26T22:00:00.193Z"),
          span: "hourly",
          usedPercent: 6,
        },
        {
          duration: 168 * HOUR,
          kind: "window",
          resetsAt: new Date("2026-10-29T08:00:00.193Z"),
          span: "weekly",
          usedPercent: 46,
        },
        {
          duration: 168 * HOUR,
          kind: "window",
          model: "Fable",
          resetsAt: new Date("2026-10-29T08:00:00.193Z"),
          span: "weekly",
          usedPercent: 45,
        },
      ],
    });

    const capOf = async (patch: Record<string, unknown>) =>
      (await read({ usage: liveUsage(patch) })).limits.find(
        (limit) => limit.kind === "spend-cap"
      );
    const caps: [string, Record<string, unknown>, object | undefined][] = [
      [
        "spend on",
        { spend: { enabled: true, limit: usd(40_000), used: usd(1250) } },
        {
          cap: { amount: 400, unit: "usd" },
          kind: "spend-cap",
          used: { amount: 12.5, unit: "usd" },
        },
      ],
      [
        "extra usage on",
        {
          extra_usage: {
            currency: "USD",
            decimal_places: 3,
            is_enabled: true,
            monthly_limit: 50_000,
            used_credits: 5000,
          },
        },
        { cap: { amount: 50 }, used: { amount: 5 } },
      ],
      [
        "extra usage in cents by default",
        {
          extra_usage: {
            currency: "USD",
            is_enabled: true,
            monthly_limit: 5000,
            used_credits: 500,
          },
        },
        { cap: { amount: 50 }, used: { amount: 5 } },
      ],
      [
        "spend in euros",
        {
          spend: {
            enabled: true,
            limit: usd(400, "EUR"),
            used: usd(1, "EUR"),
          },
        },
        undefined,
      ],
      ["extra usage off", {}, undefined],
    ];
    for (const [stage, patch, cap] of caps) {
      const found = await capOf(patch);
      if (cap === undefined) {
        expect(found, stage).toBe(undefined);
      } else {
        expect(found, stage).toMatchObject(cap);
      }
    }

    const clamped = await read({
      usage: liveUsage({
        extra_usage: null,
        five_hour: { resets_at: 1_793_052_000, utilization: 140 },
        model_scoped: [
          { display_name: "Opus 4.5!", utilization: 12 },
          { display_name: "Opus 4.5!", utilization: 99 },
          { display_name: "Sonnet", utilization: null },
          { utilization: 3 },
          "junk",
        ],
        seven_day: { utilization: -5 },
      }),
    });
    expect(
      clamped.limits.map(
        (limit) =>
          limit.kind === "window" && [
            limit.span,
            limit.model,
            limit.usedPercent,
            limit.resetsAt,
          ]
      ),
      "clamped, model-scoped once each"
    ).toEqual([
      ["hourly", undefined, 100, new Date("2026-10-26T22:00:00Z")],
      ["weekly", undefined, 0, undefined],
      ["weekly", "Opus 4.5!", 12, undefined],
    ]);
    expect(clamped.details, "no extra usage details").toEqual({
      anthropic: {},
    });

    const unsupported = await read({
      init: { account: { email: "Team@Example.com" } },
      usage: { rate_limits: null, rate_limits_available: false },
    });
    expect(unsupported, "a login with no plan limits").toEqual({
      identity: { email: "Team@Example.com", id: "team@example.com" },
      limits: [],
      unsupported: "This Claude login reports no plan limits.",
    });

    const refusals: [string, ClaudeScript, unknown][] = [
      [
        "Bedrock login",
        { init: { account: { apiProvider: "bedrock" } }, usage: HANG },
        {
          billing: "metered",
          limits: [],
          unsupported:
            "This Claude Code login uses bedrock, which has no plan limits.",
        },
      ],
      [
        "API key login",
        {
          init: {
            account: {
              apiKeySource: "ANTHROPIC_API_KEY",
              apiProvider: "firstParty",
            },
          },
          usage: HANG,
        },
        {
          billing: "metered",
          limits: [],
          unsupported:
            "This Claude Code login uses an API key (ANTHROPIC_API_KEY), which has no plan limits.",
        },
      ],
      [
        "signed out",
        { init: { account: { tokenSource: "none" } }, usage: HANG },
        { limits: [] },
      ],
    ];
    for (const [stage, script, reading] of refusals) {
      expect(await read(script), stage).toEqual(reading);
    }

    const failures: [string, ClaudeScript, string][] = [
      [
        "no windows",
        {
          usage: liveUsage({
            five_hour: null,
            model_scoped: [],
            seven_day: null,
          }),
        },
        "Claude Code reported no limits for a signed-in login.",
      ],
      [
        "an empty answer",
        { usage: {} },
        "Claude Code reported no limits for a signed-in login.",
      ],
      [
        "a failed start",
        { init: new Error("Claude Code exited with code 1") },
        "Claude Code exited with code 1",
      ],
      [
        "a start that hangs",
        { init: HANG },
        "Claude Code did not start within 50 ms.",
      ],
      [
        "usage that hangs",
        { usage: HANG },
        "Claude Code did not report usage within 50 ms.",
      ],
    ];
    for (const [stage, script, message] of failures) {
      await expect(read(script), stage).rejects.toThrow(message);
    }

    expect(
      claude.sessions.every(
        (session) =>
          session.closed && session.options.abortController?.signal.aborted
      ),
      "every session closed and aborted"
    ).toBe(true);
    const prompt = claude.sessions[0]?.prompt[Symbol.asyncIterator]();
    expect(await prompt?.next(), "the prompt sends nothing").toEqual({
      done: true,
      value: undefined,
    });
  });

  it("routes each login to its own config dir, binary, and environment", async () => {
    const home = await tempHome();
    const claude = fakeClaude();
    const env = {
      ANTHROPIC_API_KEY: "sk-ant-secret",
      CLAUDE_CODE_OAUTH_TOKEN: "token",
      CLAUDE_CONFIG_DIR: "/elsewhere",
      HOME: home,
      PATH: "",
    };
    const provider = createAnthropic({ env, home, query: claude.query });
    const lastEnv = () => claude.sessions.at(-1)?.options.env;

    await provider({ configDir: "~/.claude" }).limits();
    expect(lastEnv(), "the default login").toEqual({
      CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
      CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      HOME: home,
      PATH: "",
    });

    await provider({
      binPath: "/opt/bin/claude-custom",
      configDir: "~/.claude-work",
      name: "work",
    }).limits();
    expect(
      claude.sessions.at(-1)?.options.pathToClaudeCodeExecutable,
      "binPath"
    ).toBe("/opt/bin/claude-custom");
    expect(lastEnv()?.CLAUDE_CONFIG_DIR, "another config dir").toBe(
      join(home, ".claude-work")
    );

    const scopedDir = join(home, "scoped-claude");
    await provider({
      env: { CLAUDE_CONFIG_DIR: scopedDir, HOME: home, PATH: "/custom/bin" },
    }).limits();
    expect(lastEnv(), "scoped env").toMatchObject({
      CLAUDE_CONFIG_DIR: scopedDir,
      PATH: "/custom/bin",
    });

    const oauth = provider({
      auth: "env",
      env: { CLAUDE_CODE_OAUTH_TOKEN: "oauth", HOME: home },
      name: "oauth",
    });
    expect(oauth.billing, "an OAuth token is an allowance").toBe("allowance");
    await oauth.limits();
    expect(lastEnv(), "env auth keeps its token").toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
    });

    const envHome = await tempHome();
    const fromEnv = createAnthropic({ query: claude.query });
    await fromEnv({ env: { HOME: envHome } }).limits();
    expect(claude.sessions.at(-1)?.options.cwd, "home from env").toBe(envHome);

    const hung = fakeClaude(() => ({ init: HANG }));
    const hanging = createAnthropic({ env, home, query: hung.query });
    const controller = new AbortController();
    const pending = hanging().limits({ signal: controller.signal });
    await vi.waitFor(() => {
      expect(hung.sessions, "started").toHaveLength(1);
    });
    controller.abort(new Error("caller left"));
    await expect(pending, "aborted mid-start").rejects.toThrow("caller left");
    expect(
      hung.sessions[0]?.options.abortController?.signal.aborted,
      "session aborted"
    ).toBe(true);
    await expect(
      hanging().limits({ signal: AbortSignal.abort(new Error("gone")) }),
      "aborted before start"
    ).rejects.toThrow("gone");
    expect(hung.sessions, "never started when aborted early").toHaveLength(1);
  });

  it("finds the default login by what is on disk, never by the environment's key", async () => {
    const home = await tempHome();
    const env = { ANTHROPIC_API_KEY: "sk-ant", HOME: home };
    const provider = createAnthropic({ env, home, query: fakeClaude().query });
    const customClaude = fakeClaude();
    const custom = createAnthropic({
      env: { CLAUDE_CONFIG_DIR: join(home, "other") },
      home,
      query: customClaude.query,
    });
    const found = async () => [
      (await provider.defaultAccount())?.name,
      (await custom.defaultAccount())?.name,
    ];

    expect(await found(), "nothing on disk").toEqual([undefined, undefined]);
    await touch(join(home, ".claude", "projects", "p", "s.jsonl"));
    expect(await found(), "history alone").toEqual(["anthropic", undefined]);
    await touch(join(home, "other", ".claude.json"));
    expect(await found(), "a custom dir's state file").toEqual([
      "anthropic",
      "anthropic",
    ]);
    await (await custom.defaultAccount())?.limits();
    expect(
      customClaude.sessions[0]?.options.env?.CLAUDE_CONFIG_DIR,
      "the custom default keeps its config dir"
    ).toBe(join(home, "other"));

    const fresh = await tempHome();
    const signedIn = createAnthropic({ env: {}, home: fresh });
    await touch(join(fresh, ".claude.json"));
    expect(
      (await signedIn.defaultAccount())?.name,
      "the default login's state file"
    ).toBe("anthropic");
    const other = await tempHome();
    const credentialed = createAnthropic({ env: {}, home: other });
    await touch(join(other, ".claude", ".credentials.json"));
    expect(
      await credentialed.defaultAccount(),
      "a credentials file"
    ).toMatchObject({ name: "anthropic" });
    expect(
      JSON.stringify(await credentialed.defaultAccount()),
      "no credential on the account"
    ).not.toContain("credential");
  });

  it("detects metered and allowance billing from the environment", async () => {
    const cases: [string, Record<string, string>, string | undefined][] = [
      ["Bedrock", { CLAUDE_CODE_USE_BEDROCK: "1" }, "Amazon Bedrock"],
      ["Vertex", { CLAUDE_CODE_USE_VERTEX: " TRUE " }, "Google Vertex AI"],
      ["Foundry", { CLAUDE_CODE_USE_FOUNDRY: "1" }, "Azure Foundry"],
      ["Bedrock off", { CLAUDE_CODE_USE_BEDROCK: "0" }, undefined],
      [
        "a proxy",
        { ANTHROPIC_BASE_URL: "https://proxy.acme.internal" },
        "custom Anthropic base URL",
      ],
      [
        "an unreadable base URL",
        { ANTHROPIC_BASE_URL: "not a url" },
        "custom Anthropic base URL",
      ],
      [
        "the first-party URL",
        { ANTHROPIC_BASE_URL: "https://api.anthropic.com/v1" },
        undefined,
      ],
      ["an API key", { ANTHROPIC_API_KEY: "sk-ant" }, "an API key"],
      ["an auth token", { ANTHROPIC_AUTH_TOKEN: "tok" }, "an API key"],
      [
        "a key beside OAuth",
        { ANTHROPIC_API_KEY: "sk-ant", CLAUDE_CODE_OAUTH_TOKEN: "oauth" },
        "an API key",
      ],
      [
        "OAuth",
        { CLAUDE_CODE_OAUTH_TOKEN: "oauth" },
        "an OAuth subscription token",
      ],
      ["blank values", { ANTHROPIC_API_KEY: "  " }, undefined],
    ];
    for (const [stage, env, reason] of cases) {
      const detected = detectAnthropicEnvBilling(env);
      expect(detected?.reason, stage).toEqual(
        reason === undefined ? undefined : expect.stringContaining(reason)
      );
      const billing = stage === "OAuth" ? "allowance" : "metered";
      expect(detected?.billing, `${stage} billing`).toBe(
        reason === undefined ? undefined : billing
      );
    }

    const hung = fakeClaude(() => ({ init: HANG }));
    const provider = createAnthropic({
      auth: "env",
      env: {},
      query: hung.query,
    });
    const usage = createUsage();
    usage.add(provider({ env: { CLAUDE_CODE_USE_VERTEX: "1" }, name: "gcp" }));
    expect(
      await usage.query("gcp", { history: false }),
      "metered"
    ).toMatchObject({
      billing: "metered",
      limits: [],
      unsupported:
        "This Claude Code instance uses Google Vertex AI, which has no plan limits.",
    });
    expect(hung.sessions, "metered never starts Claude Code").toEqual([]);
  });
});

describe("Claude history", () => {
  const SINCE = new Date("2026-10-28T00:00:00Z");
  const RECENT = new Date();
  const turnUsage = {
    cache_creation_input_tokens: 300,
    cache_read_input_tokens: 2000,
    input_tokens: 10,
    output_tokens: 50,
    output_tokens_details: { thinking_tokens: 20 },
  };
  const assistant = (
    id: string | undefined,
    model: string,
    timestamp = "2026-10-28T12:00:00Z",
    extra: Record<string, unknown> = {}
  ) => ({
    message: {
      ...(id ? { id: `msg_${id}` } : {}),
      model,
      usage: { ...turnUsage, ...extra },
    },
    ...(id ? { requestId: `req_${id}` } : {}),
    sessionId: "s1",
    timestamp,
    type: "assistant",
  });

  it("counts each response once, in the span, per session and model, priced at list", async () => {
    const home = await tempHome();
    const projects = join(home, ".claude", "projects", "-repo");
    const one = assistant("1", "claude-sonnet-4-5");
    await writeJsonl(
      join(projects, "s1.jsonl"),
      [
        { message: { content: "hi" }, type: "user" },
        one,
        one,
        assistant("2", "claude-sonnet-4-5", "2026-10-27T23:00:00Z"),
        assistant("3", "<synthetic>"),
        assistant("4", "claude-mystery-9"),
        assistant("5", "claude-sonnet-4-5", "2026-10-28T13:00:00Z", {
          speed: "fast",
        }),
        assistant(undefined, "claude-sonnet-4-5"),
        assistant(undefined, "claude-sonnet-4-5"),
        { ...assistant("6", "claude-sonnet-4-5"), timestamp: "whenever" },
        {
          message: { id: "x", model: "claude-sonnet-4-5", usage: null },
          type: "assistant",
        },
        { ...assistant("7", ""), message: { id: "y", usage: turnUsage } },
      ],
      RECENT
    );
    await writeJsonl(
      join(projects, "s2.jsonl"),
      [one, { ...assistant("8", "claude-sonnet-4-5"), sessionId: "s2" }],
      RECENT
    );
    await writeJsonl(
      join(projects, "s3.jsonl"),
      [{ ...assistant("9", "claude-sonnet-4-5"), sessionId: undefined }],
      RECENT
    );
    await writeJsonl(
      join(projects, "s1", "subagents", "agent-a.jsonl"),
      [assistant("10", "claude-sonnet-4-5")],
      RECENT
    );
    await writeJsonl(
      join(projects, "old.jsonl"),
      [assistant("11", "claude-sonnet-4-5")],
      new Date("2026-10-01T00:00:00Z")
    );
    const provider = createAnthropic({ catalog: TEST_CATALOG, env: {}, home });
    const consumption = await provider().history(SINCE);
    const turn = {
      cachedInputTokens: 2000,
      cacheWriteTokens: 300,
      inputTokens: 10,
      outputTokens: 50,
      reasoningTokens: 20,
    };
    const times = (n: number) =>
      Object.fromEntries(
        Object.entries(turn).map(([key, value]) => [key, value * n])
      );

    expect(consumption?.since, "since").toEqual(SINCE);
    expect(
      consumption?.bySession.map(({ model, quantities, session }) => [
        session,
        model,
        quantities,
      ]),
      "sessions"
    ).toEqual([
      ["s1", "claude-sonnet-4-5", times(5)],
      ["s1", "claude-mystery-9", turn],
      ["s2", "claude-sonnet-4-5", turn],
      ["s3", "claude-sonnet-4-5", turn],
    ]);
    const [s1, mystery, s2] = consumption?.bySession ?? [];
    expect(s1?.charge, "fast work unpriced").toBe(undefined);
    expect(mystery?.charge, "unlisted model unpriced").toBe(undefined);
    expect(s2?.charge, "standard work at list").toEqual({
      amount: { amount: expect.closeTo(0.002_505, 9), unit: "usd" },
      basis: "notional",
    });
    expect(consumption?.charge, "a total needs every price").toBe(undefined);

    const metered = createAnthropic({
      auth: "env",
      catalog: TEST_CATALOG,
      env: { ANTHROPIC_API_KEY: "sk-ant" },
      home,
    });
    expect(
      (await metered({ configDir: join(home, "nothing") }).history(SINCE))
        ?.bySession,
      "no history yet"
    ).toEqual([]);
    expect(
      (await metered().history(SINCE))?.bySession[2]?.charge?.basis,
      "an API key is billed as priced"
    ).toBe("priced");
    expect(
      (await createAnthropic({ env: {}, home })().history(SINCE))?.charge,
      "no catalog, no charge"
    ).toBe(undefined);
    await expect(
      provider().history(SINCE, {
        signal: AbortSignal.abort(new Error("stop")),
      }),
      "aborted"
    ).rejects.toThrow("stop");
  });

  it("fails a history it cannot read in full, rather than undercounting", async () => {
    const home = await tempHome();
    const projects = join(home, ".claude", "projects");
    await writeJsonl(join(projects, "-repo", "s1.jsonl"), [
      assistant("1", "claude-sonnet-4-5"),
    ]);
    const locked = join(projects, "-locked");
    await writeJsonl(join(locked, "s2.jsonl"), [
      assistant("2", "claude-sonnet-4-5"),
    ]);
    const provider = createAnthropic({ catalog: TEST_CATALOG, env: {}, home });
    await chmod(locked, 0o000);
    try {
      await expect(
        provider().history(SINCE),
        "unreadable dir"
      ).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(locked, 0o700);
    }

    const file = await tempHome();
    await touch(join(file, ".claude", "projects"));
    await expect(
      createAnthropic({ env: {}, home: file })().history(SINCE),
      "a root that is a file"
    ).rejects.toMatchObject({ code: "ENOTDIR" });

    const usage = createUsage();
    usage.add(
      createAnthropic({ env: {}, home: file, query: fakeClaude().query })()
    );
    const snapshot = await usage.query("anthropic", { since: SINCE });
    expect(snapshot.consumptionFailed, "reported on the snapshot").toContain(
      "ENOTDIR"
    );
    expect(snapshot.weekly?.usedPercent, "limits still read").toBe(46);
  });
});

describe("Anthropic OAuth usage", () => {
  const NOW = new Date("2026-10-28T12:00:00Z");

  it("requests /api/oauth/usage with beta header, redirect error policy, and decodes windows, caps, and early resets", async () => {
    const calls: { init: RequestInit | undefined; url: string }[] = [];
    const grant = (id: string, extra: Record<string, unknown>) => ({
      id,
      usable_now: true,
      ...extra,
    });
    const reading = await readAnthropicOAuthUsage({
      accessToken: "sk-ant-oat01-secret-token",
      clock: () => NOW,
      fetch: async (input, init) => {
        calls.push({ init, url: String(input) });
        return new Response(
          JSON.stringify({
            cedar_ember: {
              eligible: true,
              grants: [
                grant("grant_hourly_1", {
                  clears: ["five_hour"],
                  ends_at: "2026-11-01T00:00:00Z",
                  paused: false,
                  resets_left: 2,
                  type: "session",
                }),
                grant("grant_fable_1", {
                  clears: ["seven_day"],
                  ends_at: "2026-11-02T00:00:00Z",
                  gives_back_weekly: true,
                  resets_left: 1,
                }),
                grant("grant_expired", {
                  ends_at: "2026-10-27T00:00:00Z",
                  resets_left: 3,
                  type: "weekly",
                }),
                grant("grant_bad_date", {
                  ends_at: "2026-02-31T00:00:00Z",
                  resets_left: 1,
                  type: "weekly",
                }),
                grant("grant_paused", {
                  paused: true,
                  resets_left: 1,
                  type: "full",
                }),
                grant("INVALID ID!", { resets_left: 5, type: "full" }),
                grant("grant_unknown_kind", {
                  resets_left: 2,
                  type: "mystery",
                }),
                grant("grant_zero_left", { resets_left: 0, type: "weekly" }),
              ],
              next_grant_id: "grant_hourly_1",
            },
            extra_usage: {
              currency: "USD",
              decimal_places: 2,
              is_enabled: true,
              monthly_limit: 5000,
              used_credits: 1250,
            },
            five_hour: {
              resets_at: "2026-10-28T17:00:00Z",
              utilization: 24,
            },
            model_scoped: [
              {
                display_name: "Opus",
                resets_at: "2026-11-04T00:00:00Z",
                utilization: 60,
              },
            ],
            seven_day: {
              resets_at: "2026-11-04T00:00:00Z",
              utilization: 55,
            },
            seven_day_opus: {
              resets_at: "2026-11-04T00:00:00Z",
              utilization: 99,
            },
            seven_day_sonnet: {
              resets_at: "2026-11-04T00:00:00Z",
              utilization: 18,
            },
          }),
          { status: 200 }
        );
      },
      includeEarlyResets: true,
      userAgent: "claude-cli/2.0.0 (external, cli)",
    });

    expect(calls, "single request").toHaveLength(1);
    expect(calls[0]?.url, "endpoint with early resets query").toBe(
      "https://api.anthropic.com/api/oauth/usage?cedar_ember=1"
    );
    expect(calls[0]?.init?.method, "HTTP GET").toBe("GET");
    expect(calls[0]?.init?.redirect, "refuses redirects").toBe("error");
    expect(calls[0]?.init?.headers, "OAuth headers").toEqual({
      accept: "application/json",
      "anthropic-beta": "oauth-2025-04-20",
      authorization: "Bearer sk-ant-oat01-secret-token",
      "user-agent": "claude-cli/2.0.0 (external, cli)",
    });

    expect(reading, "decoded reading").toEqual({
      details: {
        anthropic: {
          earlyResets: {
            availableCount: 3,
            nextExpiresAt: new Date("2026-11-01T00:00:00Z"),
            nextGrantId: "grant_hourly_1",
            options: [
              {
                availableCount: 2,
                expiresAt: new Date("2026-11-01T00:00:00Z"),
                grantId: "grant_hourly_1",
                kind: "hourly",
              },
              {
                availableCount: 1,
                expiresAt: new Date("2026-11-02T00:00:00Z"),
                grantId: "grant_fable_1",
                kind: "fable",
              },
            ],
          },
          extraUsage: { enabled: true },
        },
      },
      limits: [
        {
          duration: 5 * HOUR,
          kind: "window",
          resetsAt: new Date("2026-10-28T17:00:00Z"),
          span: "hourly",
          usedPercent: 24,
        },
        {
          duration: 168 * HOUR,
          kind: "window",
          resetsAt: new Date("2026-11-04T00:00:00Z"),
          span: "weekly",
          usedPercent: 55,
        },
        {
          duration: 168 * HOUR,
          kind: "window",
          model: "Opus",
          resetsAt: new Date("2026-11-04T00:00:00Z"),
          span: "weekly",
          usedPercent: 60,
        },
        {
          duration: 168 * HOUR,
          kind: "window",
          model: "Sonnet",
          resetsAt: new Date("2026-11-04T00:00:00Z"),
          span: "weekly",
          usedPercent: 18,
        },
        {
          cap: { amount: 50, unit: "usd" },
          kind: "spend-cap",
          used: { amount: 12.5, unit: "usd" },
        },
      ],
    });
  });

  it("refuses redirects, invalid tokens, HTTP errors, empty payloads, timeouts, and caller aborts without leaking tokens", async () => {
    const fetchSpy = vi.fn<() => Promise<Response>>();
    const secret = "sk-ant-oat01-never-leak";

    const invalidInputs: [
      string,
      Parameters<typeof readAnthropicOAuthUsage>[0],
      string,
    ][] = [
      [
        "blank token",
        { accessToken: "   ", fetch: fetchSpy },
        "missing or invalid",
      ],
      [
        "CRLF token",
        { accessToken: `${secret}\r\nX-Injected: 1`, fetch: fetchSpy },
        "missing or invalid",
      ],
      [
        "space in token",
        { accessToken: `${secret} extra`, fetch: fetchSpy },
        "missing or invalid",
      ],
      [
        "non-ASCII token",
        { accessToken: `${secret}é`, fetch: fetchSpy },
        "missing or invalid",
      ],
      [
        "CRLF user-agent",
        { accessToken: secret, fetch: fetchSpy, userAgent: "bad\nagent" },
        "user-agent",
      ],
      ...([0, -5, Number.NaN] as const).map(
        (
          timeoutMs
        ): [string, Parameters<typeof readAnthropicOAuthUsage>[0], string] => [
          `invalid timeout ${String(timeoutMs)}`,
          { accessToken: secret, fetch: fetchSpy, timeoutMs },
          "positive finite number",
        ]
      ),
    ];
    for (const [label, opts, message] of invalidInputs) {
      await expect(readAnthropicOAuthUsage(opts), label).rejects.toThrow(
        message
      );
    }
    expect(
      fetchSpy,
      "invalid inputs never invoke fetch"
    ).not.toHaveBeenCalled();

    const redirectedResponse = new Response(null, { status: 200 });
    Object.defineProperty(redirectedResponse, "redirected", { value: true });
    for (const [label, response] of [
      ["redirected flag refused", redirectedResponse],
      ["3xx response refused", new Response(null, { status: 302 })],
    ] as const) {
      await expect(
        readAnthropicOAuthUsage({
          accessToken: secret,
          fetch: async () => response,
        }),
        label
      ).rejects.toThrow("redirect");
    }

    const unauthorizedError = await readAnthropicOAuthUsage({
      accessToken: secret,
      fetch: async () => new Response("nope", { status: 401 }),
    }).catch((error: unknown) => error);
    expect(String(unauthorizedError), "401 message").toContain("unauthorized");
    expect(String(unauthorizedError), "token never leaked").not.toContain(
      secret
    );

    const trackBody = (bytes: number, status: number) => {
      let cancelled = false;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          cancel: () => {
            cancelled = true;
          },
          start: (c) => c.enqueue(new Uint8Array(bytes)),
        }),
        { status }
      );
      return { isCancelled: () => cancelled, response };
    };
    for (const [label, bytes, status, expected] of [
      ["5xx failure", 3, 503, "HTTP 503"],
      [
        "oversized OAuth response rejected",
        1024 * 1024 + 64,
        200,
        "exceeded maximum allowed size",
      ],
    ] as const) {
      const tracked = trackBody(bytes, status);
      await expect(
        readAnthropicOAuthUsage({
          accessToken: secret,
          fetch: async () => tracked.response,
        }),
        label
      ).rejects.toThrow(expected);
      expect(tracked.isCancelled(), `${label}: body cancelled`).toBe(true);
    }

    expect(
      () => decodeAnthropicOAuthUsage({}, NOW),
      "empty response rejected"
    ).toThrow("no limits");

    const rawScoped = decodeAnthropicOAuthUsage(
      {
        cedar_ember: {
          eligible: true,
          grants: [
            {
              clears: ["seven_day"],
              id: "grant_weekly_only",
              resets_left: 2,
              usable_now: true,
            },
            {
              clears: ["five_hour", "unknown_bucket"],
              id: "grant_unknown_clears",
              resets_left: 4,
              usable_now: true,
            },
            {
              id: "grant_used_up",
              resets_left: 0,
              type: "full",
              usable_now: true,
            },
          ],
          next_grant_id: "grant_used_up",
        },
        extra_usage: {
          decimal_places: 2,
          is_enabled: true,
          monthly_limit: 2500,
          used_credits: 500,
        },
        limits: [
          {
            kind: "weekly_scoped",
            percent: 45,
            resets_at: "2026-11-04T00:00:00Z",
            scope: { model: { display_name: "Fable", id: null } },
          },
          {
            kind: "weekly_scoped",
            percent: 70,
            resets_at: "2026-11-04T00:00:00Z",
            scope: { model: "Opus 4" },
          },
        ],
        model_scoped: [
          { display_name: "Opus", utilization: 60 },
          { display_name: "opus", utilization: 99 },
        ],
        seven_day_oauth_apps: { utilization: 10 },
        seven_day_opus: { utilization: 88 },
      },
      NOW
    );
    expect(
      rawScoped,
      "raw kind=weekly_scoped with object scope.model, omitted currency cap, and exact case-insensitive dedup"
    ).toEqual({
      details: {
        anthropic: {
          earlyResets: {
            availableCount: 2,
            options: [
              {
                availableCount: 2,
                grantId: "grant_weekly_only",
                kind: "weekly",
              },
            ],
          },
          extraUsage: { enabled: true },
        },
      },
      limits: [
        {
          duration: 168 * HOUR,
          kind: "window",
          model: "Opus",
          span: "weekly",
          usedPercent: 60,
        },
        {
          duration: 168 * HOUR,
          kind: "window",
          model: "Fable",
          resetsAt: new Date("2026-11-04T00:00:00Z"),
          span: "weekly",
          usedPercent: 45,
        },
        {
          duration: 168 * HOUR,
          kind: "window",
          model: "Opus 4",
          resetsAt: new Date("2026-11-04T00:00:00Z"),
          span: "weekly",
          usedPercent: 70,
        },
        {
          cap: { amount: 25, unit: "usd" },
          kind: "spend-cap",
          used: { amount: 5, unit: "usd" },
        },
      ],
    });

    const syncAbort = new AbortController();
    for (const [label, opts, message] of [
      [
        "timeout rejects even when transport ignores signal",
        {
          accessToken: secret,
          fetch: () => new Promise<Response>(() => undefined),
          timeoutMs: 25,
        },
        "did not respond within 25 ms",
      ],
      [
        "timeout aborts fetch",
        {
          accessToken: secret,
          fetch: (_input: unknown, init?: RequestInit) =>
            new Promise<Response>((_r, reject) =>
              init?.signal?.addEventListener("abort", () =>
                reject(init.signal?.reason)
              )
            ),
          timeoutMs: 25,
        },
        "did not respond within 25 ms",
      ],
      [
        "pre-aborted signal",
        {
          accessToken: secret,
          fetch: fetchSpy,
          signal: AbortSignal.abort(new Error("caller cancelled")),
        },
        "caller cancelled",
      ],
      [
        "fractional positive timeout",
        {
          accessToken: secret,
          fetch: () => new Promise<Response>(() => undefined),
          timeoutMs: 0.5,
        },
        "did not respond within 0.5 ms",
      ],
      [
        "timeout rejects even when body cancel never settles",
        {
          accessToken: secret,
          fetch: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                cancel: () => new Promise<void>(() => undefined),
                pull: () => new Promise<void>(() => undefined),
              }),
              { status: 200 }
            ),
          timeoutMs: 25,
        },
        "did not respond within 25 ms",
      ],
      [
        "synchronously aborted transport leaves no unhandled rejection",
        {
          accessToken: secret,
          fetch: () => {
            syncAbort.abort(new Error("aborted synchronously"));
            return Promise.reject(new Error("late transport failure"));
          },
          signal: syncAbort.signal,
        },
        "aborted synchronously",
      ],
    ] as const) {
      await expect(readAnthropicOAuthUsage(opts), label).rejects.toThrow(
        message
      );
    }
  });
});
