import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { nodeStartedAt } from "@foundry/lib/node/process-identity";

import { createUsage } from "@foundry/usage";
import {
  type AntigravityMachine,
  createAntigravity,
  decodeAntigravityUsageOutput,
  detectAntigravityEnvBilling,
} from "@foundry/usage/providers/antigravity";
import { describe, expect, it, onTestFinished } from "vitest";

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
    expect(snapshot.limits).toMatchObject([
      {
        duration: 5 * HOUR,
        kind: "window",
        model: "Gemini",
        resetsAt: new Date("2026-12-12T04:00:00Z"),
        span: "hourly",
        usedPercent: expect.closeTo(28, 5),
      },
      {
        duration: WEEK,
        kind: "window",
        model: "Gemini",
        span: "weekly",
        usedPercent: 60,
      },
      {
        duration: 5 * HOUR,
        exhausted: true,
        kind: "window",
        model: "Claude / GPT",
        resetsAt: new Date("2026-12-12T05:30:00Z"),
        span: "hourly",
        usedPercent: 100,
      },
    ]);
    expect(
      "resetsAt" in (snapshot.limits[1] ?? {}),
      "epoch reset_time <= 0 is omitted"
    ).toBe(false);

    for (const [label, raw, expected] of [
      ["invalid JSON", "{not-json", "invalid JSON"],
      [
        "error status",
        JSON.stringify({ status: "ERROR" }),
        "unexpected usage payload",
      ],
      [
        "empty buckets",
        JSON.stringify({
          command: {
            data: { groups: [{ buckets: [], name: "Gemini" }] },
            name: "usage",
          },
          status: "SUCCESS",
        }),
        "did not return usable quota information",
      ],
    ] as const) {
      expect(() => decodeAntigravityUsageOutput(raw), label).toThrow(expected);
    }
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

    for (const [label, outcome, expected] of [
      [
        "sign-in required returns unsupported",
        { code: 1, stderr: "Please sign in with `agy login` first.\n" },
        { unsupported: "Sign in with Google to see Antigravity limits." },
      ],
      [
        "old CLI without usage subcommand returns update hint",
        { code: 2, stderr: 'error: unexpected argument "usage" found\n' },
        {
          unsupported: "Update Antigravity to 1.5.22 or newer to see limits.",
        },
      ],
      [
        "missing binary",
        { error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) },
        { error: "Antigravity is not installed" },
      ],
      [
        "unexpected exit",
        { code: 1, stderr: "unexpected crash" },
        { error: "Antigravity usage command failed" },
      ],
    ] as const) {
      nextOutcome = outcome;
      if ("unsupported" in expected) {
        expect(await provider().limits(), label).toEqual({
          limits: [],
          unsupported: expected.unsupported,
        });
      } else {
        await expect(provider().limits(), label).rejects.toThrow(
          expected.error
        );
      }
    }

    const spawnsBeforeMetered = spawnCount;
    for (const [opts, unsupported] of [
      [
        {
          auth: "env",
          authMethod: "gemini-api-key",
          env: { GEMINI_API_KEY: "api-key", HOME: home },
        },
        "This Antigravity instance uses API-key or Agent Platform billing, which has no plan limits.",
      ],
      [
        { auth: "env", env: { GOOGLE_API_KEY: "google-key", HOME: home } },
        "This Antigravity instance uses an API key, which has no plan limits.",
      ],
    ] as [Parameters<typeof provider>[0], string][]) {
      expect(await provider(opts).limits()).toEqual({
        billing: "metered",
        limits: [],
        unsupported,
      });
    }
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
    let capturedEnv: Record<string, string> = {};
    let observedHomeMode = 0;
    let observedCopiedToken = "";
    const envCapturing = (machine: Partial<AntigravityMachine>) =>
      createAntigravity({
        binPath: "/opt/agy",
        env: { HOME: home, PATH: "/usr/bin" },
        spawn: (_command, _args, opts) => {
          capturedEnv = opts.env;
          if (
            opts.env.HOME &&
            opts.env.HOME !== home &&
            opts.env.HOME !== envHome
          ) {
            observedHomeMode = statSync(opts.env.HOME).mode % 0o1000;
            observedCopiedToken = readFileSync(
              join(
                opts.env.HOME,
                ".gemini",
                "antigravity-cli",
                "antigravity-oauth-token"
              ),
              "utf8"
            );
          }
          return fakeProcess({ code: 0, stdout: VALID_USAGE_JSON });
        },
        timeoutMs: 2000,
        ...machine,
      });

    const envHome = await tempHome();
    const scopedReading = await envCapturing({ home })({
      configDir: scopedProfile,
    }).limits();
    expect(scopedReading.billing).toBe("allowance");
    expect(scopedReading.limits).toHaveLength(3);
    expect(capturedEnv.HOME).not.toBe(home);
    expect(capturedEnv.GEMINI_HOME).toBe(
      join(capturedEnv.HOME ?? "", ".gemini")
    );
    expect(capturedEnv.SSH_CONNECTION).toBeTruthy();
    expect(observedHomeMode).toBe(0o700);
    expect(observedCopiedToken).toBe('{"access_token":"scoped-token"}');
    expect(
      existsSync(capturedEnv.HOME ?? ""),
      "temporary isolated HOME is removed after scoped usage read"
    ).toBe(false);

    await mkdir(join(envHome, ".gemini", "antigravity-acp"), {
      recursive: true,
    });
    const envOnly = envCapturing({ env: { HOME: envHome, PATH: "/usr/bin" } });
    expect(
      await envOnly.defaultAccount(),
      "detect honors machine.env.HOME when machine.home is omitted"
    ).toBeDefined();
    expect((await envOnly().limits()).limits).toHaveLength(3);
    expect(capturedEnv.HOME).toBe(envHome);
    expect(capturedEnv.GEMINI_HOME).toBe(join(envHome, ".gemini"));

    expect(
      (await envCapturing({ home: envHome })().limits()).limits
    ).toHaveLength(3);
    expect(
      capturedEnv.HOME,
      "unscoped usageEnvOf syncs HOME to credential.home"
    ).toBe(envHome);
  });

  it("tears down orphaned process-group grandchildren on timeout", async () => {
    const home = await tempHome();
    const pidFile = join(home, "grandchild.pid");
    const fakeBin = join(home, "fake-agy");
    await writeFile(
      fakeBin,
      `#!/bin/sh\nsleep 60 &\necho $! > '${pidFile}'\nexec sleep 60\n`
    );
    await chmod(fakeBin, 0o755);

    const realProvider = createAntigravity({
      binPath: fakeBin,
      env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      home,
      timeoutMs: 250,
    });
    await expect(
      realProvider().limits(),
      "stalled CLI times out"
    ).rejects.toThrow("Antigravity did not report usage within 250 ms.");

    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    let gone = false;
    for (let i = 0; i < 100; i += 1) {
      if (nodeStartedAt(grandchildPid) === null) {
        gone = true;
        break;
      }
      await new Promise((done) => setTimeout(done, 20));
    }
    expect(gone, "grandchild process torn down with process group").toBe(true);
  });

  it("rejects symlinked scoped credentials and sweeps stale foundry-agy-usage temp dirs", async () => {
    const home = await tempHome();
    const scopedDir = join(home, "scoped-gemini");
    const acpDir = join(scopedDir, "antigravity-acp");
    await mkdir(acpDir, { recursive: true });
    const target = join(home, "outside.txt");
    await writeFile(target, "outside-secret");
    await symlink(target, join(acpDir, "antigravity-oauth-token"));

    const staleDir = await mkdtemp(join(tmpdir(), "foundry-agy-usage-stale-"));
    onTestFinished(() => rm(staleDir, { force: true, recursive: true }));
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(staleDir, oldTime, oldTime);

    const provider = createAntigravity({
      env: { HOME: home },
      home,
      spawn: () => fakeProcess({ stdout: "{}" }),
    });
    await expect(
      provider({ configDir: scopedDir, name: "symlinked" }).limits(),
      "symlinked credential refused"
    ).rejects.toThrow("non-regular Antigravity credential file");
    await expect(
      lstat(staleDir),
      "stale temp dir swept on entry"
    ).rejects.toThrow();
  });
});
