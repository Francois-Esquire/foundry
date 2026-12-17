import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createUsage } from "@foundry/usage";
import {
  createOpencode,
  decodeOpencodeStatsOutput,
  detectOpencodeBilling,
  type SpawnOpencode,
} from "@foundry/usage/providers/opencode";
import { describe, expect, it } from "vitest";

const SUBSCRIPTION_QUOTA_PATTERN = /subscription quota limits/i;
const API_KEY_PATTERN = /API key/i;

function fakeSpawn(payload: {
  readonly code?: number;
  readonly stderr?: string;
  readonly stdout?: string;
}): {
  readonly calls: Array<{
    readonly args: readonly string[];
    readonly command: string;
    readonly env: Record<string, string>;
  }>;
  readonly spawn: SpawnOpencode;
} {
  const calls: Array<{
    readonly args: readonly string[];
    readonly command: string;
    readonly env: Record<string, string>;
  }> = [];
  const spawn: SpawnOpencode = (command, args, options) => {
    calls.push({ args, command, env: options.env });
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(emitter, {
      kill: () => true,
      stderr,
      stdout,
    }) as unknown as ChildProcess;
    queueMicrotask(() => {
      if (payload.stdout !== undefined) {
        stdout.write(payload.stdout);
      }
      if (payload.stderr !== undefined) {
        stderr.write(payload.stderr);
      }
      stdout.end();
      stderr.end();
      emitter.emit("exit", payload.code ?? 0);
    });
    return child;
  };
  return { calls, spawn };
}

describe("OpenCode usage provider", () => {
  it("sweeps billing detection, v2.5.1 stats JSON decoding, limits reporting, history reading, and auth.json detection", async () => {
    expect(detectOpencodeBilling({}, { auth: "login" }).billing).toBe(
      "allowance"
    );
    expect(detectOpencodeBilling({}, { auth: "env" }).billing).toBe("metered");
    expect(detectOpencodeBilling({ OPENCODE_API_KEY: "sk-oc" }).billing).toBe(
      "metered"
    );
    expect(detectOpencodeBilling({}).billing).toBe("allowance");

    const sampleStats = JSON.stringify({
      cost: 1.25,
      models: [
        {
          cost: 1.25,
          model: {
            id: "claude-sonnet-4-6",
            providerID: "anthropic",
            variant: "default",
          },
          tokens: {
            cache: { read: 200, write: 50 },
            input: 1000,
            output: 400,
            reasoning: 100,
          },
        },
        {
          cost: 0.25,
          model: {
            id: "vercel/google/gemini-4-neon",
            providerID: "vercel",
          },
          tokens: {
            cache: { read: 0, write: 0 },
            input: 500,
            output: 100,
            reasoning: 0,
          },
        },
      ],
      sessions: 2,
      tokens: {
        cache: { read: 200, write: 50 },
        input: 1500,
        output: 500,
        reasoning: 100,
      },
    });
    const since = new Date("2026-12-01T00:00:00Z");
    const decoded = decodeOpencodeStatsOutput(sampleStats, since);
    expect(decoded?.total).toEqual({
      cachedInputTokens: 200,
      cacheWriteTokens: 50,
      inputTokens: 1500,
      outputTokens: 500,
      reasoningTokens: 100,
    });
    expect(decoded?.charge).toEqual({
      amount: { amount: 1.25, unit: "usd" },
      basis: "reported",
    });
    expect(decoded?.bySession).toHaveLength(2);
    expect(decoded?.bySession[0]?.model).toBe("anthropic/claude-sonnet-4-6");
    expect(decoded?.bySession[1]?.model).toBe("vercel/google/gemini-4-neon");
    expect(decodeOpencodeStatsOutput("not-json", since)).toBeUndefined();

    const dir = await mkdtemp(join(tmpdir(), "foundry-opencode-usage-"));
    try {
      const dataDir = join(dir, "xdg-data");
      await mkdir(join(dataDir, "opencode"), { recursive: true });
      await writeFile(join(dataDir, "opencode", "auth.json"), "{}", "utf8");

      const spawner = fakeSpawn({
        stderr: "standalone server started\n",
        stdout: sampleStats,
      });
      const opencode = createOpencode({
        binPath: "/opt/homebrew/bin/opencode",
        env: { HOME: dir, XDG_DATA_HOME: dataDir },
        home: dir,
        spawn: spawner.spawn,
      });

      const usage = createUsage();
      usage.use(opencode);
      await usage.initialize();
      const [loginSnapshot] = await usage.query({ since });
      expect(loginSnapshot?.provider).toBe("opencode");
      expect(loginSnapshot?.billing).toBe("allowance");
      expect(loginSnapshot?.limits).toEqual([]);
      expect(loginSnapshot?.unsupported).toMatch(SUBSCRIPTION_QUOTA_PATTERN);
      expect(loginSnapshot?.consumption?.total.inputTokens).toBe(1500);
      expect(loginSnapshot?.consumption?.charge?.basis).toBe("notional");
      expect(spawner.calls[0]?.args.slice(0, 4)).toEqual([
        "stats",
        "--json",
        "--full",
        "--standalone",
      ]);

      const meteredAccount = opencode({
        auth: "env",
        dataDir,
        env: { HOME: dir, OPENCODE_API_KEY: "sk-test" },
        name: "opencode-api",
      });
      const meteredUsage = createUsage();
      meteredUsage.add(meteredAccount);
      const [meteredSnapshot] = await meteredUsage.query({ since });
      expect(meteredSnapshot?.billing).toBe("metered");
      expect(meteredSnapshot?.unsupported).toMatch(API_KEY_PATTERN);
      expect(meteredSnapshot?.consumption?.charge?.basis).toBe("reported");
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it("handles non-zero exit from opencode stats cleanly by omitting consumption", async () => {
    const spawner = fakeSpawn({ code: 1, stderr: "error\n", stdout: "" });
    const opencode = createOpencode({
      env: { HOME: "/tmp" },
      home: "/tmp",
      spawn: spawner.spawn,
    });
    const usage = createUsage();
    usage.add(
      opencode({ auth: "login", env: { HOME: "/tmp" }, name: "opencode" })
    );
    const [snapshot] = await usage.query({ since: new Date() });
    expect(snapshot?.failed).toBeUndefined();
    expect(snapshot?.consumption).toBeUndefined();
  });

  it("resolves HOME from machine.env when machine.home is omitted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "foundry-opencode-home-"));
    try {
      const expectedDataDir = join(dir, ".local", "share");
      await mkdir(join(expectedDataDir, "opencode"), { recursive: true });
      await writeFile(
        join(expectedDataDir, "opencode", "auth.json"),
        "{}",
        "utf8"
      );

      const spawner = fakeSpawn({ stdout: "{}" });
      const opencode = createOpencode({
        env: { HOME: dir },
        spawn: spawner.spawn,
      });

      const usage = createUsage();
      usage.use(opencode);
      await usage.initialize();
      const snapshots = await usage.query({ since: new Date() });
      expect(snapshots).toHaveLength(1);
      expect(spawner.calls[0]?.env.XDG_DATA_HOME).toBe(expectedDataDir);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});
