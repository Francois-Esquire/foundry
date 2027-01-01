import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type {
  HarnessPermissionProfile,
  HarnessTurnDriver,
  StreamPart,
} from "@foundry/core/agents";
import type { Container, SandboxPipedProcess } from "@foundry/sandbox";
import { createContainers } from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import {
  createFakeDriver,
  type FakeDriverOptions,
} from "@foundry/sandbox/testing";
import type { SandboxSessionSettings } from "~/lib/sandbox";

export function createTempDirs() {
  const dirs: string[] = [];
  return {
    cleanup() {
      for (const dir of dirs.splice(0)) {
        rmSync(dir, { force: true, recursive: true });
      }
    },
    tempDir(prefix: string): string {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
  };
}

export function writeExecutable(path: string, body: string): string {
  writeFileSync(path, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

export function fakePipedProcess(options: { autoExit?: boolean } = {}) {
  const autoExit = options.autoExit ?? true;
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exitDeferred = Promise.withResolvers<{ readonly exitCode: number }>();
  let exitCode: number | null = null;
  let killed = false;

  const finishExit = (code = 0, signal = "SIGTERM") => {
    if (exitCode !== null) {
      return;
    }
    exitCode = code;
    stdout.end();
    stderr.end();
    exitDeferred.resolve({ exitCode: code });
    emitter.emit("exit", code, signal);
  };

  const proc: SandboxPipedProcess & {
    readonly stderr: PassThrough;
    readonly stdin: PassThrough;
    readonly stdout: PassThrough;
  } = {
    get exitCode() {
      return exitCode;
    },
    exited: exitDeferred.promise,
    kill() {
      killed = true;
      stdout.end();
      stderr.end();
      if (autoExit) {
        finishExit(0, "SIGTERM");
      }
      return true;
    },
    get killed() {
      return killed;
    },
    off(event, listener) {
      emitter.off(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    on(event, listener) {
      emitter.on(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    once(event, listener) {
      emitter.once(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    removeListener(event, listener) {
      emitter.removeListener(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    stderr,
    stdin,
    stdout,
  };

  return { finishExit, isKilled: () => killed, proc };
}

export async function withFakeContainer<T>(
  options: {
    readonly driver?: FakeDriverOptions;
    readonly env?: Readonly<Record<string, string>>;
    readonly label: string;
  },
  work: (
    container: Container,
    runtime: ReturnType<typeof createFakeDriver>
  ) => Promise<T>
): Promise<T> {
  const runtime = createFakeDriver(options.driver);
  const containers = createContainers({
    ...(options.env === undefined ? {} : { defaults: { env: options.env } }),
    driver: runtime,
    instanceLabel: options.label,
    store: new MemoryContainerStore(),
  });
  const container = await containers.start({ image: "fixture" });
  try {
    return await work(container, runtime);
  } finally {
    await containers.shutdown();
  }
}

export const DEFAULT_ATTENDED_PROFILE: HarnessPermissionProfile = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 5,
  mode: "attended",
  unresolved: "ask",
};

export async function runDriverTurn(
  driver: HarnessTurnDriver,
  overrides: Partial<Parameters<HarnessTurnDriver["run"]>[0]> & {
    readonly input: string;
  }
): Promise<{ readonly parts: readonly StreamPart[]; readonly text: string }> {
  const stream = await driver.run({
    onActivity: async () => undefined,
    onSessionId: async () => undefined,
    onToolEvent: async () => undefined,
    permission: async () => ({ behavior: "deny", message: "unused" }),
    profile: DEFAULT_ATTENDED_PROFILE,
    question: async () => ({ outcome: "declined", reason: "unused" }),
    sessionId: "sess-1",
    signal: new AbortController().signal,
    ...overrides,
  });
  const parts: StreamPart[] = [];
  let text = "";
  for await (const part of stream) {
    parts.push(part);
    if (part.type === "text-delta") {
      text += part.text;
    }
  }
  return { parts, text };
}

export function makeSandboxDriverSettings(
  overrides: Partial<SandboxSessionSettings> &
    Pick<SandboxSessionSettings, "container" | "harness" | "modelId">
): SandboxSessionSettings {
  return {
    agentId: "agent-sandbox",
    hostCwd: "/host",
    instructions: "",
    options: { authority: {} as never, sandbox: {} as never },
    provider: overrides.harness,
    sessionId: "sandbox-sess-1",
    signal: new AbortController().signal,
    store: {} as never,
    write: () => undefined,
    ...overrides,
  };
}
