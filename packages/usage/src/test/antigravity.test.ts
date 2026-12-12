import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { createUsage } from "@foundry/usage";
import {
  type AntigravityMachine,
  createAntigravity,
  decodeAntigravityUsageOutput,
  detectAntigravityEnvBilling,
} from "@foundry/usage/providers/antigravity";
import { describe, expect, it } from "vitest";

import { tempHome } from "./helpers/home";

type Spawn = NonNullable<AntigravityMachine["spawn"]>;

const HOUR = 3_600_000;
const WEEK = 168 * HOUR;

function fakeProcess(outcome: {
  readonly code?: number;
  readonly error?: Error & { code?: string };
  readonly stderr?: string;
  readonly stdout?: string;
}) {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(emitter, {
    kill: () => true,
    stderr,
    stdout,
  });
  queueMicrotask(() => {
    if (outcome.error !== undefined) {
      emitter.emit("error", outcome.error);
      stdout.end();
      stderr.end();
      return;
    }
    if (outcome.stdout !== undefined) {
      stdout.write(outcome.stdout);
    }
    if (outcome.stderr !== undefined) {
      stderr.write(outcome.stderr);
    }
    stdout.end();
    stderr.end();
    emitter.emit("exit", outcome.code ?? 0, null);
  });
  return child;
}

const VALID_USAGE_JSON = JSON.stringify({
  command: {
    data: {
      groups: [
        {
          buckets: [
            {
              id: "gemini-5h",
              name: "5-hour",
              remaining_fraction: 0.72,
              reset_time: "2026-12-12T04:00:00Z",
              window: "5h",
            },
            {
              id: "gemini-weekly",
              name: "Weekly",
              remaining_fraction: 0.4,
              reset_time: "1970-01-01T00:00:00Z",
              window: "weekly",
            },
          ],
          name: "Gemini",
        },
        {
          buckets: [
            {
              id: "claude-5h",
              name: "5-hour",
              remaining_fraction: -0.2,
              reset_time: "2026-12-12T05:30:00Z",
              window: "5h",
            },
            {
              id: "ignored-unknown",
              name: "Unknown",
              remaining_fraction: 0.5,
              window: "mystery",
            },
          ],
          name: "Claude / GPT",
        },
      ],
    },
    name: "usage",
  },
  status: "SUCCESS",
});

describe("Antigravity usage provider", () => {
  it("decodes agy usage --json limits, ignores epoch resets, strips conflicting env, and detects local profiles", async () => {
    const home = await tempHome();
    const geminiHome = join(home, ".gemini");
    const calls: {
      readonly args: readonly string[];
      readonly command: string;
      readonly env: Record<string, string>;
    }[] = [];

    const spawn: Spawn = (command, args, options) => {
      calls.push({ args, command, env: options.env });
      return fakeProcess({ code: 0, stdout: VALID_USAGE_JSON });
    };

    const provider = createAntigravity({
      binPath: "/opt/agy",
      env: {
        AGY_ACP_CCPA_PROJECT: "ccpa",
        GEMINI_API_KEY: "should-strip",
        GOOGLE_API_KEY: "should-strip",
        GOOGLE_APPLICATION_CREDENTIALS: "/tmp/sa.json",
        GOOGLE_CLOUD_PROJECT: "gcp-proj",
        HOME: home,
        PATH: "/usr/bin",
      },
      home,
      spawn,
      timeoutMs: 2000,
    });

    expect(
      await provider.defaultAccount(),
      "undetected before antigravity profile exists"
    ).toBeUndefined();

    await mkdir(join(geminiHome, "antigravity-acp"), { recursive: true });
    expect(
      await provider.defaultAccount(),
      "detected once antigravity-acp exists"
    ).toBeDefined();

    const usage = createUsage();
    usage.add(provider({ name: "agy" }));
    const snapshot = await usage.query("agy");

    expect(
      calls,
      "spawns agy usage --json once with stripped OAuth env"
    ).toHaveLength(1);
    expect(calls[0]?.command).toBe("/opt/agy");
    expect(calls[0]?.args).toEqual(["usage", "--json"]);
    expect(calls[0]?.env).toEqual({
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      GEMINI_HOME: geminiHome,
      HOME: home,
      PATH: "/usr/bin",
    });

    expect(snapshot.billing).toBe("allowance");
    expect(snapshot.limits).toHaveLength(3);
    expect(snapshot.limits[0]).toMatchObject({
      duration: 5 * HOUR,
      kind: "window",
      model: "Gemini",
      resetsAt: new Date("2026-12-12T04:00:00Z"),
      span: "hourly",
    });
    expect(
      snapshot.limits[0]?.kind === "window" && snapshot.limits[0].usedPercent
    ).toBeCloseTo(28, 5);
    expect(
      snapshot.limits[1],
      "epoch reset_time <= 0 is omitted"
    ).toMatchObject({
      duration: WEEK,
      kind: "window",
      model: "Gemini",
      span: "weekly",
      usedPercent: 60,
    });
    expect("resetsAt" in (snapshot.limits[1] ?? {})).toBe(false);
    expect(snapshot.limits[2]).toMatchObject({
      duration: 5 * HOUR,
      exhausted: true,
      kind: "window",
      model: "Claude / GPT",
      resetsAt: new Date("2026-12-12T05:30:00Z"),
      span: "hourly",
      usedPercent: 100,
    });

    expect(() => decodeAntigravityUsageOutput("{not-json")).toThrow(
      "invalid JSON"
    );
    expect(() =>
      decodeAntigravityUsageOutput(JSON.stringify({ status: "ERROR" }))
    ).toThrow("unexpected usage payload");
    expect(() =>
      decodeAntigravityUsageOutput(
        JSON.stringify({
          command: {
            data: { groups: [{ buckets: [], name: "Gemini" }] },
            name: "usage",
          },
          status: "SUCCESS",
        })
      )
    ).toThrow("did not return usable quota information");
  });

  it("handles sign-in/old-CLI unsupported errors, process failures, and metered billing skips without spawning agy", async () => {
    const home = await tempHome();
    let spawnCount = 0;
    let nextOutcome: Parameters<typeof fakeProcess>[0] = {
      code: 1,
      stderr: "Please sign in with `agy login` first.\n",
    };

    const provider = createAntigravity({
      binPath: "/opt/agy",
      env: { HOME: home },
      home,
      spawn: () => {
        spawnCount += 1;
        return fakeProcess(nextOutcome);
      },
      timeoutMs: 2000,
    });

    expect(
      await provider().limits(),
      "sign-in required returns unsupported"
    ).toEqual({
      limits: [],
      unsupported: "Sign in with Google to see Antigravity limits.",
    });

    nextOutcome = {
      code: 2,
      stderr: 'error: unexpected argument "usage" found\n',
    };
    expect(
      await provider().limits(),
      "old CLI without usage subcommand returns update hint"
    ).toEqual({
      limits: [],
      unsupported: "Update Antigravity to 1.5.22 or newer to see limits.",
    });

    nextOutcome = {
      error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
    };
    await expect(provider().limits()).rejects.toThrow(
      "Antigravity is not installed"
    );

    nextOutcome = { code: 1, stderr: "unexpected crash" };
    await expect(provider().limits()).rejects.toThrow(
      "Antigravity usage command failed"
    );

    const spawnsBeforeMetered = spawnCount;
    const meteredApiKey = provider({
      auth: "env",
      authMethod: "gemini-api-key",
      env: { GEMINI_API_KEY: "api-key", HOME: home },
    });
    expect(await meteredApiKey.limits()).toEqual({
      billing: "metered",
      limits: [],
      unsupported:
        "This Antigravity instance uses API-key or Agent Platform billing, which has no plan limits.",
    });

    const meteredEnv = provider({
      auth: "env",
      env: { GOOGLE_API_KEY: "google-key", HOME: home },
    });
    expect(await meteredEnv.limits()).toEqual({
      billing: "metered",
      limits: [],
      unsupported:
        "This Antigravity instance uses an API key, which has no plan limits.",
    });

    expect(spawnCount, "metered accounts never spawn agy usage --json").toBe(
      spawnsBeforeMetered
    );

    expect(
      detectAntigravityEnvBilling({ GOOGLE_GENAI_USE_VERTEXAI: "true" })
    ).toMatchObject({ billing: "metered" });
    expect(
      detectAntigravityEnvBilling(
        { GEMINI_API_KEY: "ignored-for-oauth" },
        "oauth-personal"
      )
    ).toBeUndefined();

    const scopedProfile = join(home, "scoped-profile");
    await mkdir(join(scopedProfile, "antigravity-acp"), { recursive: true });
    const scopedSpawnsBeforeMissing = spawnCount;
    expect(
      await provider({ configDir: scopedProfile }).limits(),
      "scoped configDir without credential files fails closed without spawning agy or reading host HOME"
    ).toEqual({
      limits: [],
      unsupported: "Sign in with Google to see Antigravity limits.",
    });
    expect(spawnCount).toBe(scopedSpawnsBeforeMissing);

    await writeFile(
      join(scopedProfile, "antigravity-acp", "antigravity-oauth-token"),
      '{"access_token":"scoped-token"}'
    );
    let observedIsolatedHome = "";
    let observedCopiedToken = "";
    let observedHomeMode = 0;
    const scopedProvider = createAntigravity({
      binPath: "/opt/agy",
      env: { HOME: home, PATH: "/usr/bin" },
      home,
      spawn: (_command, _args, opts) => {
        observedIsolatedHome = opts.env.HOME ?? "";
        observedHomeMode = statSync(observedIsolatedHome).mode % 0o1000;
        observedCopiedToken = readFileSync(
          join(
            observedIsolatedHome,
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token"
          ),
          "utf8"
        );
        expect(opts.env.GEMINI_HOME).toBe(
          join(observedIsolatedHome, ".gemini")
        );
        expect(opts.env.SSH_CONNECTION).toBeTruthy();
        return fakeProcess({ code: 0, stdout: VALID_USAGE_JSON });
      },
      timeoutMs: 2000,
    });
    const scopedReading = await scopedProvider({
      configDir: scopedProfile,
    }).limits();
    expect(scopedReading.billing).toBe("allowance");
    expect(scopedReading.limits).toHaveLength(3);
    expect(observedIsolatedHome).not.toBe(home);
    expect(observedHomeMode).toBe(0o700);
    expect(observedCopiedToken).toBe('{"access_token":"scoped-token"}');
    expect(
      existsSync(observedIsolatedHome),
      "temporary isolated HOME is removed after scoped usage read"
    ).toBe(false);

    const envHome = await tempHome();
    await mkdir(join(envHome, ".gemini", "antigravity-acp"), {
      recursive: true,
    });
    let observedMachineEnvHome = "";
    let observedMachineGeminiHome = "";
    const envOnlyProvider = createAntigravity({
      binPath: "/opt/agy",
      env: { HOME: envHome, PATH: "/usr/bin" },
      spawn: (_command, _args, opts) => {
        observedMachineEnvHome = opts.env.HOME ?? "";
        observedMachineGeminiHome = opts.env.GEMINI_HOME ?? "";
        return fakeProcess({ code: 0, stdout: VALID_USAGE_JSON });
      },
      timeoutMs: 2000,
    });
    expect(
      await envOnlyProvider.defaultAccount(),
      "detect honors machine.env.HOME when machine.home is omitted"
    ).toBeDefined();
    expect((await envOnlyProvider().limits()).limits).toHaveLength(3);
    expect(observedMachineEnvHome).toBe(envHome);
    expect(observedMachineGeminiHome).toBe(join(envHome, ".gemini"));

    let observedSyncedHome = "";
    const homeOverrideProvider = createAntigravity({
      binPath: "/opt/agy",
      env: { HOME: home, PATH: "/usr/bin" },
      home: envHome,
      spawn: (_command, _args, opts) => {
        observedSyncedHome = opts.env.HOME ?? "";
        return fakeProcess({ code: 0, stdout: VALID_USAGE_JSON });
      },
      timeoutMs: 2000,
    });
    expect((await homeOverrideProvider().limits()).limits).toHaveLength(3);
    expect(
      observedSyncedHome,
      "unscoped usageEnvOf syncs HOME to credential.home"
    ).toBe(envHome);
  });
});
