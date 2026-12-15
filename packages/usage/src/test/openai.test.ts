import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createUsage } from "@foundry/usage";
import {
  createOpenAI,
  detectOpenAIEnvBilling,
  type OpenAIMachine,
} from "@foundry/usage/providers/openai";
import { describe, expect, it } from "vitest";

import CODEX_PRO from "./fixtures/codex-pro.json";
import { codexSpawn, FakeCodex, REFUSED } from "./helpers/fake-codex";
import { tempHome, touch, writeJsonl } from "./helpers/home";
import { TEST_CATALOG } from "./helpers/setup";

const MINUTE = 60_000;
type Spawn = NonNullable<OpenAIMachine["spawn"]>;

const SIGNED_IN = {
  "account/rateLimits/read": CODEX_PRO.rateLimits,
  "account/read": CODEX_PRO.account,
};

const scripted = async () => {
  const home = await tempHome();
  let next: Record<string, unknown> = SIGNED_IN;
  let before: string[] = [];
  const children: FakeCodex[] = [];
  const spawn: Spawn = () => {
    const child = new FakeCodex(next, { before });
    children.push(child);
    return child;
  };
  const provider = createOpenAI({
    env: { HOME: home },
    home,
    spawn,
    timeoutMs: 1000,
  });
  const read = (results: Record<string, unknown>, lines: string[] = []) => {
    next = results;
    before = lines;
    return provider().limits();
  };
  const limitsOf = (
    rateLimits: unknown,
    account: unknown = CODEX_PRO.account
  ) => read({ "account/rateLimits/read": rateLimits, "account/read": account });
  return { children, home, limitsOf, read };
};

describe("a Codex login", () => {
  it("reads every shape of limits the app-server reports", async () => {
    const { children, limitsOf, read } = await scripted();

    expect(await read(SIGNED_IN), "the live Pro response").toEqual({
      details: {
        openai: {
          resetCredits: {
            available: 2,
            nextExpiresAt: new Date(1_793_299_987_000),
          },
        },
      },
      identity: { email: "user@example.com", id: "workspace-1", plan: "pro" },
      limits: [
        {
          duration: 10_080 * MINUTE,
          kind: "window",
          resetsAt: new Date(1_793_634_156_000),
          span: "weekly",
          usedPercent: 25,
        },
        { kind: "credit-balance", remaining: 57_812.782_562_5 },
      ],
    });
    expect(children[0]?.methods, "handshake, account, then limits").toEqual([
      "initialize",
      "initialized",
      "account/read",
      "account/rateLimits/read",
    ]);

    const spans: [string, Record<string, unknown>, unknown[]][] = [
      [
        "by position",
        { primary: { usedPercent: 5 }, secondary: { usedPercent: 6 } },
        [
          ["hourly", 300, 5],
          ["weekly", 10_080, 6],
        ],
      ],
      [
        "free plan",
        { planType: "free", primary: { usedPercent: 5 } },
        [["monthly", 43_200, 5]],
      ],
      [
        "go plan",
        { planType: "go", primary: { usedPercent: 5 } },
        [["monthly", 43_200, 5]],
      ],
      [
        "clamped",
        { primary: { usedPercent: 140, windowDurationMins: 300 } },
        [["hourly", 300, 100]],
      ],
      [
        "an hour",
        {
          primary: { usedPercent: 7, windowDurationMins: 60 },
          secondary: { usedPercent: "n/a" },
        },
        [["custom", 60, 7]],
      ],
    ];
    for (const [stage, snapshot, windows] of spans) {
      const reading = await limitsOf({ rateLimits: snapshot });
      expect(
        reading.limits.flatMap((limit) =>
          limit.kind === "window"
            ? [[limit.span, limit.duration / MINUTE, limit.usedPercent]]
            : []
        ),
        stage
      ).toEqual(windows);
    }

    const preferred = await limitsOf({
      rateLimits: { primary: { usedPercent: 90 } },
      rateLimitsByLimitId: {
        codex: {
          primary: { usedPercent: 10 },
          rateLimitReachedType: "rate_limit_reached",
        },
      },
    });
    expect(preferred.limits, "the codex limit id first").toMatchObject([
      { usedPercent: 10 },
    ]);
    expect(preferred.details?.openai?.limitReached, "what stopped it").toBe(
      "rate_limit_reached"
    );

    const identities: [string, unknown, unknown, unknown][] = [
      [
        "workspace routing",
        CODEX_PRO.account,
        { rateLimits: { primary: { usedPercent: 1 } } },
        { email: "user@example.com", id: "workspace-1", plan: "pro" },
      ],
      [
        "email alone",
        { account: { email: "solo@example.com", type: "chatgpt" } },
        { rateLimits: { primary: { usedPercent: 1 } } },
        { email: "solo@example.com", id: "solo@example.com" },
      ],
      [
        "nothing to name it",
        { account: { type: "chatgpt" } },
        { rateLimits: { primary: { usedPercent: 1 } } },
        undefined,
      ],
    ];
    for (const [stage, account, rateLimits, identity] of identities) {
      expect((await limitsOf(rateLimits, account)).identity, stage).toEqual(
        identity
      );
    }

    const extras = await limitsOf({
      rateLimitResetCredits: {
        availableCount: -1,
        credits: [{ expiresAt: 1_800_000_000, status: "redeemed" }],
      },
      rateLimits: {
        credits: { balance: "lots" },
        primary: { usedPercent: 1 },
      },
    });
    expect(extras.limits, "unreadable credits are left out").toHaveLength(1);
    expect(extras.details, "no reset credits left").toEqual({
      openai: { resetCredits: { available: 0 } },
    });
    expect(
      (
        await limitsOf({
          rateLimitResetCredits: { availableCount: 1, credits: "none" },
          rateLimits: { primary: { usedPercent: 1 } },
        })
      ).details,
      "reset credits without a list"
    ).toEqual({ openai: { resetCredits: { available: 1 } } });

    const refusals: [string, unknown, unknown][] = [
      [
        "an API key",
        { account: { type: "apiKey" } },
        {
          billing: "metered",
          limits: [],
          unsupported:
            "This Codex login uses an API key, which has no plan limits.",
        },
      ],
      [
        "Amazon Bedrock",
        { account: { type: "amazonBedrock" } },
        {
          billing: "metered",
          limits: [],
          unsupported:
            "This Codex login uses Amazon Bedrock, which has no plan limits.",
        },
      ],
      ["signed out", { account: null }, { limits: [] }],
      ["no account field", {}, { limits: [] }],
    ];
    for (const [stage, account, reading] of refusals) {
      expect(await read({ "account/read": account }), stage).toEqual(reading);
    }

    const failures: [string, () => Promise<unknown>, string][] = [
      [
        "an unknown account type",
        () => read({ "account/read": { account: { type: "azure" } } }),
        "Codex reported an unknown account type: azure.",
      ],
      [
        "another limit id",
        () =>
          limitsOf({
            rateLimits: {
              limitId: "gpt-5-codex-mini",
              primary: { usedPercent: 40 },
            },
          }),
        "Codex reported no limits for a signed-in login.",
      ],
      [
        "no windows",
        () => limitsOf({ rateLimits: { primary: null, secondary: null } }),
        "Codex reported no limits for a signed-in login.",
      ],
      [
        "a refused request",
        () =>
          read({
            ...SIGNED_IN,
            "account/rateLimits/read": new Error("auth required"),
          }),
        "Codex app-server refused a request: auth required",
      ],
      [
        "a refusal without a reason",
        () => read({ ...SIGNED_IN, "account/rateLimits/read": REFUSED }),
        "Codex app-server refused a request.",
      ],
      [
        "invalid JSON",
        () => read(SIGNED_IN, ["{not json"]),
        "Codex app-server wrote invalid JSON.",
      ],
      [
        "a server that never answers",
        () => read({ "account/read": CODEX_PRO.account }),
        "Codex did not report usage within 1000 ms.",
      ],
    ];
    for (const [stage, pending, message] of failures) {
      await expect(pending(), stage).rejects.toThrow(message);
    }

    const asking = await read(SIGNED_IN, [
      '{"id":99,"method":"item/tool/requestUserInput"}',
      '{"method":"thread/started"}',
      '{"id":"stray","result":{}}',
    ]);
    expect(asking.identity?.id, "server requests do not derail it").toBe(
      "workspace-1"
    );
    expect(children.at(-1)?.replies, "server requests are declined").toEqual([
      { error: { code: -32_601, message: "Unsupported" }, id: 99 },
    ]);
    expect(
      children.every((child) => child.killed),
      "every server stopped"
    ).toBe(true);
  });

  it("stops a server however it ends, and fails when codex is missing or dies", async () => {
    const home = await tempHome();
    const make =
      (
        act: (child: FakeCodex) => void,
        results: Record<string, unknown> = {},
        ignores: NodeJS.Signals[] = [],
        prepare: (child: FakeCodex) => void = () => undefined
      ) =>
      () => {
        const children: FakeCodex[] = [];
        const spawn: Spawn = () => {
          const child = new FakeCodex(results, { ignores });
          prepare(child);
          children.push(child);
          setTimeout(() => act(child), 1);
          return child;
        };
        return {
          account: createOpenAI({ env: {}, home, spawn, timeoutMs: 200 })(),
          children,
        };
      };

    const stubborn = make(() => undefined, SIGNED_IN, ["SIGTERM"])();
    expect(
      (await stubborn.account.limits()).identity?.id,
      "a stubborn server still answers"
    ).toBe("workspace-1");
    expect(stubborn.children[0]?.signals, "killed after a grace").toEqual([
      "SIGTERM",
      "SIGKILL",
    ]);

    const throwing = make(
      () => undefined,
      SIGNED_IN,
      [],
      (c) => {
        c.kill = () => {
          throw new Error("kill ESRCH");
        };
      }
    )();
    expect(
      (await throwing.account.limits()).identity?.id,
      "a kill that throws"
    ).toBe("workspace-1");
    expect(throwing.children[0]?.killed, "it never exited").toBe(false);

    const failures: [
      string,
      () => { account: { limits(): Promise<unknown> } },
      string,
    ][] = [
      [
        "not installed",
        make((c) =>
          c.emit(
            "error",
            Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" })
          )
        ),
        "Codex is not installed: no `codex` on PATH.",
      ],
      [
        "cannot run",
        make((c) =>
          c.emit(
            "error",
            Object.assign(new Error("spawn codex EACCES"), { code: "EACCES" })
          )
        ),
        "spawn codex EACCES",
      ],
      ["exits", make((c) => c.emit("exit")), "Codex app-server exited."],
      [
        "stops reading",
        make((c) => c.stdin.destroy(new Error("EPIPE"))),
        "Codex app-server stopped reading.",
      ],
    ];
    for (const [stage, start, message] of failures) {
      await expect(start().account.limits(), stage).rejects.toThrow(message);
    }

    const quiet = make(() => undefined)();
    const controller = new AbortController();
    const pending = quiet.account.limits({ signal: controller.signal });
    setTimeout(() => controller.abort(new Error("caller left")), 5);
    await expect(pending, "aborted mid-read").rejects.toThrow("caller left");
    expect(quiet.children[0]?.killed, "stopped on abort").toBe(true);
    const early = make(() => undefined)();
    await expect(
      early.account.limits({ signal: AbortSignal.abort(new Error("gone")) }),
      "aborted before start"
    ).rejects.toThrow("gone");
    expect(early.children, "never spawned when aborted early").toEqual([]);
  });

  it("talks to a real codex app-server process", async () => {
    const home = await tempHome();
    const script = join(home, "codex");
    await writeFile(
      script,
      `#!/usr/bin/env node
const results = ${JSON.stringify({ ...SIGNED_IN, initialize: {} })};
process.stderr.write("codex app-server starting\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop();
  for (const line of lines) {
    const { id, method } = JSON.parse(line);
    if (id !== undefined) {
      process.stdout.write(JSON.stringify({ id, result: results[method] }) + "\\n");
    }
  }
});
`
    );
    await chmod(script, 0o755);
    const usage = createUsage();
    usage.add(
      createOpenAI({ env: { HOME: home, PATH: process.env.PATH }, home })({
        binPath: script,
      })
    );
    const snapshot = await usage.query("openai", { history: false });
    expect(snapshot.identity, "identity from the process").toEqual({
      email: "user@example.com",
      id: "workspace-1",
      plan: "pro",
    });
    expect(snapshot.weekly?.usedPercent, "weekly from the process").toBe(25);

    usage.add(
      createOpenAI({ env: { HOME: home }, home })({
        binPath: join(home, "missing-codex"),
        name: "missing",
      })
    );
    expect(
      (await usage.query("missing", { history: false })).failed,
      "a missing binary"
    ).toBe("Codex is not installed: no `codex` on PATH.");
  });

  it("routes each login to its own CODEX_HOME and finds the default one on disk", async () => {
    const home = await tempHome();
    const codex = codexSpawn(() => SIGNED_IN);
    const provider = createOpenAI({
      env: {
        CODEX_API_KEY: "k",
        HOME: home,
        OPENAI_API_KEY: "sk",
        PATH: "/bin",
      },
      home,
      spawn: codex.spawn,
    });
    const last = () => {
      const { command, env } = codex.children.at(-1) ?? {};
      return [command, env];
    };

    await provider({
      binPath: "/opt/bin/codex-custom",
      configDir: "~/.codex-personal",
      name: "personal",
    }).limits();
    expect(last(), "another login with its binary").toEqual([
      "/opt/bin/codex-custom",
      { CODEX_HOME: join(home, ".codex-personal"), HOME: home, PATH: "/bin" },
    ]);
    const scopedDir = join(home, "scoped-codex");
    await provider({
      env: { CODEX_HOME: scopedDir, HOME: home, PATH: "/custom/bin" },
    }).limits();
    expect(last(), "scoped env").toEqual([
      "codex",
      { CODEX_HOME: scopedDir, HOME: home, PATH: "/custom/bin" },
    ]);
    await provider({
      auth: "env",
      env: {
        CODEX_HOME: scopedDir,
        HOME: home,
        OPENAI_BASE_URL: "https://api.openai.com/v1",
      },
    }).limits();
    expect(last(), "env auth keeps its own variables").toEqual([
      "codex",
      {
        CODEX_HOME: scopedDir,
        HOME: home,
        OPENAI_BASE_URL: "https://api.openai.com/v1",
      },
    ]);

    expect(await provider.defaultAccount(), "nothing on disk").toBe(undefined);
    await touch(join(home, ".codex", "sessions", "2026", "rollout-a.jsonl"));
    expect((await provider.defaultAccount())?.name, "history alone").toBe(
      "openai"
    );
    await (await provider.defaultAccount())?.limits();
    expect(last(), "the default login").toEqual([
      "codex",
      { CODEX_HOME: join(home, ".codex"), HOME: home, PATH: "/bin" },
    ]);

    const custom = createOpenAI({
      env: { CODEX_HOME: join(home, "alt") },
      home,
      spawn: codex.spawn,
    });
    expect(await custom.defaultAccount(), "custom home empty").toBe(undefined);
    await touch(join(home, "alt", "auth.json"));
    const found = await custom.defaultAccount();
    await found?.limits();
    expect(last(), "a custom CODEX_HOME").toEqual([
      "codex",
      { CODEX_HOME: join(home, "alt") },
    ]);
    expect(JSON.stringify(found), "no credential").not.toContain("credential");
  });

  it("detects metered billing from the environment without starting codex", async () => {
    const cases: [string, Record<string, string>, string | undefined][] = [
      ["an API key", { OPENAI_API_KEY: "sk" }, "an API key"],
      ["a Codex key", { CODEX_API_KEY: "sk" }, "an API key"],
      [
        "a gateway",
        { OPENAI_BASE_URL: "https://gateway.acme.internal/v1" },
        "custom OpenAI base URL",
      ],
      [
        "an unreadable URL",
        { OPENAI_BASE_URL: "::" },
        "custom OpenAI base URL",
      ],
      [
        "first party",
        { OPENAI_BASE_URL: "https://api.openai.com/v1" },
        undefined,
      ],
      [
        "Azure",
        { AZURE_OPENAI_ENDPOINT: "https://east.openai.azure.com" },
        "Azure OpenAI",
      ],
      ["an Azure key", { AZURE_OPENAI_API_KEY: "az" }, "Azure OpenAI"],
      ["nothing", { OPENAI_API_KEY: " " }, undefined],
    ];
    for (const [stage, env, reason] of cases) {
      const detected = detectOpenAIEnvBilling(env);
      expect(detected?.reason, stage).toEqual(
        reason === undefined ? undefined : expect.stringContaining(reason)
      );
      expect(detected?.billing, `${stage} billing`).toBe(
        reason === undefined ? undefined : "metered"
      );
    }

    const codex = codexSpawn(() => SIGNED_IN);
    const provider = createOpenAI({ auth: "env", env: {}, spawn: codex.spawn });
    const usage = createUsage();
    usage.add(provider({ env: { OPENAI_API_KEY: "sk" }, name: "codex-api" }));
    expect(
      await usage.query("codex-api", { history: false }),
      "metered"
    ).toMatchObject({
      billing: "metered",
      unsupported:
        "This Codex instance uses an API key, which has no plan limits.",
    });
    expect(codex.children, "codex never started").toEqual([]);
  });
});

describe("Codex history", () => {
  const SINCE = new Date("2026-10-28T00:00:00Z");
  const at = (seconds: number) =>
    new Date(SINCE.getTime() + seconds * 1000).toISOString();
  const tokens = (
    input: number,
    cached: number,
    output: number,
    reasoning = 0,
    written = 0
  ) => ({
    cache_write_input_tokens: written,
    cached_input_tokens: cached,
    input_tokens: input,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: input + output,
  });
  const meta = (
    id: string,
    seconds: number,
    extra: Record<string, unknown> = {}
  ) => ({
    payload: { id, ...extra },
    timestamp: at(seconds),
    type: "session_meta",
  });
  const context = (model: string | undefined, seconds: number) => ({
    payload: { model },
    timestamp: at(seconds),
    type: "turn_context",
  });
  const count = (seconds: number, last: unknown, total?: unknown) => ({
    payload: {
      info: { last_token_usage: last, total_token_usage: total },
      type: "token_count",
    },
    timestamp: at(seconds),
    type: "event_msg",
  });
  const tier = (service_tier: string, seconds: number) => ({
    payload: {
      thread_settings: { service_tier },
      type: "thread_settings_applied",
    },
    timestamp: at(seconds),
    type: "event_msg",
  });

  const read = async (files: Record<string, readonly unknown[]>) => {
    const home = await tempHome();
    for (const [path, lines] of Object.entries(files)) {
      await writeJsonl(join(home, ".codex", path), lines, new Date());
    }
    const provider = createOpenAI({ catalog: TEST_CATALOG, env: {}, home });
    return provider().history(SINCE);
  };
  const rows = (consumption: Awaited<ReturnType<typeof read>>) =>
    consumption?.bySession.map(({ charge, model, quantities, session }) => [
      session,
      model,
      quantities,
      charge?.amount.amount,
    ]);

  it("counts each request once from its own usage, skipping copies, forks, and empty turns", async () => {
    const moved = [
      meta("moved", 1),
      context("gpt-5.5", 2),
      count(3, tokens(100, 0, 1), tokens(100, 0, 1)),
      count(4, tokens(100, 0, 1), tokens(200, 0, 2)),
    ];
    const consumption = await read({
      "archived_sessions/rollout-moved.jsonl": moved,
      "sessions/2026/10/28/rollout-a.jsonl": [
        count(-200, tokens(5, 0, 5)),
        meta("a", -100),
        meta("ignored", -100),
        context("gpt-5.5", -99),
        count(-90, tokens(1000, 0, 10), tokens(1000, 0, 10)),
        count(
          10,
          tokens(100_000, 100_000, 10_000, 4000),
          tokens(101_000, 100_000, 10_010, 4000)
        ),
        count(
          11,
          tokens(100_000, 100_000, 10_000, 4000),
          tokens(101_000, 100_000, 10_010, 4000)
        ),
        count(12, tokens(0, 0, 0), tokens(101_000, 100_000, 10_010, 4000)),
        count(13, { input_tokens: "many" }),
        context(undefined, 19),
        context("gpt-mystery", 20),
        count(
          30,
          tokens(500, 200, 5, 0, 100),
          tokens(101_500, 100_200, 10_015, 4000)
        ),
        count(31, tokens(7, 0, 1)),
        count(32, tokens(7, 0, 1)),
        { ...count(33, tokens(9, 0, 9)), timestamp: "later" },
      ],
      "sessions/2026/10/28/rollout-child.jsonl": [
        meta("child", 100, { forked_from_id: "parent" }),
        context("gpt-5.5", 100),
        count(100.01, tokens(1000, 0, 10), tokens(1000, 0, 10)),
        count(100.03, tokens(2000, 0, 20), tokens(3000, 0, 30)),
        count(110, tokens(400, 0, 4), tokens(3400, 0, 34)),
      ],
      "sessions/2026/10/28/rollout-moved.jsonl": moved,
      "sessions/2026/10/28/rollout-sub.jsonl": [
        meta("sub", 200, {
          source: { subagent: { thread_spawn: { parent_thread_id: "a" } } },
        }),
        context("gpt-5.5", 200),
        count(200.5, tokens(50, 0, 5), tokens(50, 0, 5)),
        count(205, tokens(60, 0, 6), tokens(110, 0, 11)),
      ],
    });
    expect(rows(consumption), "one row per session and model").toEqual([
      [
        "moved",
        "gpt-5.5",
        { inputTokens: 200, outputTokens: 2 },
        expect.closeTo(0.001_06, 9),
      ],
      [
        "a",
        "gpt-5.5",
        {
          cachedInputTokens: 100_000,
          outputTokens: 10_000,
          reasoningTokens: 4000,
        },
        expect.closeTo(0.35, 9),
      ],
      [
        "a",
        "gpt-mystery",
        {
          cachedInputTokens: 200,
          cacheWriteTokens: 100,
          inputTokens: 207,
          outputTokens: 6,
        },
        undefined,
      ],
      [
        "child",
        "gpt-5.5",
        { inputTokens: 400, outputTokens: 4 },
        expect.closeTo(0.002_12, 9),
      ],
      [
        "sub",
        "gpt-5.5",
        { inputTokens: 60, outputTokens: 6 },
        expect.closeTo(0.000_48, 9),
      ],
    ]);
  });

  it("prices standard work at list, and a faster tier or unlisted model not at all", async () => {
    const turn = (id: string, service: string | undefined) => [
      meta(id, 1),
      ...(service ? [tier(service, 1)] : []),
      context("gpt-5.5", 2),
      count(
        3,
        tokens(200_000, 100_000, 10_000),
        tokens(200_000, 100_000, 10_000)
      ),
    ];
    const consumption = await read({
      "sessions/2026/10/28/rollout-b.jsonl": turn("b", undefined),
      "sessions/2026/10/28/rollout-c.jsonl": turn("c", "priority"),
      "sessions/2026/10/28/rollout-d.jsonl": turn("d", "fast"),
      "sessions/2026/10/28/rollout-e.jsonl": turn("e", "ultrafast"),
      "sessions/2026/10/28/rollout-f.jsonl": turn("f", "flex"),
    });
    expect(
      consumption?.bySession.map((entry) => [entry.session, entry.charge]),
      "charges by tier"
    ).toEqual([
      [
        "b",
        {
          amount: { amount: expect.closeTo(0.85, 9), unit: "usd" },
          basis: "notional",
        },
      ],
      ["c", undefined],
      ["d", undefined],
      ["e", undefined],
      [
        "f",
        {
          amount: { amount: expect.closeTo(0.85, 9), unit: "usd" },
          basis: "notional",
        },
      ],
    ]);
    expect(consumption?.charge, "no total with unpriced work").toBe(undefined);

    const home = await tempHome();
    await writeJsonl(
      join(home, ".codex", "sessions", "old.jsonl"),
      turn("old", undefined),
      new Date("2026-10-01T00:00:00Z")
    );
    const metered = createOpenAI({
      auth: "env",
      catalog: TEST_CATALOG,
      env: { OPENAI_API_KEY: "sk" },
      home,
    })();
    expect((await metered.history(SINCE))?.bySession, "an old file").toEqual(
      []
    );
    await writeJsonl(
      join(home, ".codex", "sessions", "new.jsonl"),
      turn("new", undefined),
      new Date()
    );
    expect(
      (await metered.history(SINCE))?.charge?.basis,
      "an API key is billed as priced"
    ).toBe("priced");
    await expect(
      metered.history(SINCE, { signal: AbortSignal.abort(new Error("stop")) }),
      "aborted"
    ).rejects.toThrow("stop");

    let spawnedEnv: NodeJS.ProcessEnv | undefined;
    const sanitized = createOpenAI({
      env: { KEEP: "1", openai_api_key: "secret" },
      home,
      spawn: (_cmd, _args, options) => {
        spawnedEnv = options.env;
        return new FakeCodex({
          "account/rateLimits/read": {
            rateLimits: {
              primary: { resetsAt: 1e20, usedPercent: 10 },
            },
          },
          "account/read": CODEX_PRO.account,
        });
      },
    })();
    const sanitizedLimits = await sanitized.limits();
    expect(
      spawnedEnv,
      "case-insensitive env strip removes openai_api_key before spawning codex"
    ).not.toHaveProperty("openai_api_key");
    expect(spawnedEnv?.KEEP, "non-secret env var preserved").toBe("1");
    expect(
      sanitizedLimits.limits[0],
      "out-of-range numeric timestamp discarded instead of Invalid Date"
    ).toEqual({
      duration: 18_000_000,
      kind: "window",
      span: "hourly",
      usedPercent: 10,
    });
  });
});
