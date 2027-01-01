import { Readable, Writable } from "node:stream";
import type { CliProcess, CliSpawn } from "@foundry/models";
import {
  DEFAULT_SANDBOX_WORKING_DIRECTORY,
  SandboxError,
  type SandboxPipedProcess,
  type SandboxReadable,
  type SandboxWritable,
} from "@foundry/sandbox";
import { prepareSandboxProcess } from "@foundry/sandbox/node";
import { codexSubscriptionTokens } from "~/host/sandbox/credentials";
import {
  assertSafeContainerEnvironment,
  type CliHarness,
  reservedEnvironmentFor,
  type SandboxAuth,
  TRUSTED_PREPARE_ENVIRONMENT,
} from "~/lib/managers/cli-harnesses";
import type { SandboxDriver, SandboxSessionSettings } from "~/lib/sandbox";

function requireSpawn(settings: SandboxSessionSettings) {
  const spawn = settings.container.processes?.spawn;
  if (spawn === undefined) {
    throw new SandboxError(
      "unsupported",
      "CLI harness requires a sandbox driver that supports piped process spawning"
    );
  }
  return spawn;
}

interface EventedSandboxWritable extends SandboxWritable {
  off(event: string, listener: (...args: unknown[]) => void): this;
  once(event: string, listener: (...args: unknown[]) => void): this;
}

function isEventedWritable(
  stream: SandboxWritable
): stream is EventedSandboxWritable {
  return (
    typeof (stream as Partial<EventedSandboxWritable>).once === "function" &&
    typeof (stream as Partial<EventedSandboxWritable>).off === "function"
  );
}

function readableFromSandbox(
  stream: SandboxReadable
): ReadableStream<Uint8Array> {
  if (stream instanceof Readable) {
    return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
  }
  const iterator = stream[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async cancel() {
      await iterator.return?.();
    },
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
  });
}

function writableFromSandbox(
  stream: SandboxWritable
): WritableStream<Uint8Array> {
  if (stream instanceof Writable) {
    return Writable.toWeb(stream) as unknown as WritableStream<Uint8Array>;
  }
  const evented = isEventedWritable(stream) ? stream : undefined;
  let onStreamError: ((error: unknown) => void) | undefined;
  const detach = () => {
    if (evented && onStreamError) {
      evented.off("error", onStreamError);
      onStreamError = undefined;
    }
  };
  return new WritableStream<Uint8Array>({
    abort(reason) {
      detach();
      stream.destroy(
        reason instanceof Error ? reason : new Error(String(reason))
      );
    },
    close() {
      detach();
      stream.end();
    },
    start(controller) {
      if (evented) {
        onStreamError = (error: unknown) => {
          controller.error(
            error instanceof Error ? error : new Error(String(error))
          );
        };
        evented.once("error", onStreamError);
      }
    },
    write(chunk) {
      if (stream.destroyed) {
        throw new Error("Sandbox process stdin is closed.");
      }
      const ready = stream.write(chunk);
      if (ready || !evented) {
        return;
      }
      return new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          evented.off("drain", onDrain);
          evented.off("close", onClose);
          evented.off("error", onError);
        };
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onClose = () => {
          cleanup();
          reject(new Error("Sandbox process stdin closed while draining."));
        };
        const onError = (error: unknown) => {
          cleanup();
          reject(error instanceof Error ? error : new Error(String(error)));
        };
        evented.once("drain", onDrain);
        evented.once("close", onClose);
        evented.once("error", onError);
      });
    },
  });
}

function sandboxProcessToCliProcess(child: SandboxPipedProcess): CliProcess {
  const exited = new Promise<{
    readonly exitCode: number | null;
    readonly signal?: string | null;
  }>((resolve, reject) => {
    const cleanup = () => {
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = (exitCode: number | null, signal: string | null) => {
      cleanup();
      resolve({ exitCode, signal });
    };
    child.once("error", onError);
    child.once("exit", onExit);
    child.exited.then(
      ({ exitCode }) => {
        cleanup();
        resolve({ exitCode });
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      }
    );
  });
  return {
    exited,
    kill: async (signal) => {
      if (child.exitCode === null) {
        child.kill(signal);
        await exited.catch(() => undefined);
      }
    },
    stderr: readableFromSandbox(child.stderr),
    stdin: writableFromSandbox(child.stdin),
    stdout: readableFromSandbox(child.stdout),
  };
}

interface SandboxSpawnRequest {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

function assertSafeSpawnEnvironment(
  settings: SandboxSessionSettings,
  baseEnvironment: Readonly<Record<string, string>>,
  driverEnvironment?: Readonly<Record<string, string>>
): void {
  const reserved = [
    ...(settings.execution?.sandbox?.reservedEnvironment ?? []),
    ...(settings.descriptors?.[settings.harness]?.reservedEnvironment ?? []),
  ];
  const descriptor =
    reserved.length > 0 ? { reservedEnvironment: reserved } : undefined;
  const reservedEnvironment = reservedEnvironmentFor(
    settings.harness,
    descriptor
  );
  if (reservedEnvironment.length === 0) {
    return;
  }
  assertSafeContainerEnvironment(
    settings.harness,
    settings.container.env,
    descriptor
  );
  if (!driverEnvironment) {
    return;
  }
  const conflicts = reservedEnvironment.filter(
    (key) =>
      Object.hasOwn(driverEnvironment, key) &&
      driverEnvironment[key] !== undefined &&
      !Object.hasOwn(baseEnvironment, key)
  );
  if (conflicts.length > 0) {
    throw new Error(
      `Cannot start ${settings.harness} session: driver environment defines reserved variable(s): ${conflicts.join(", ")}.`
    );
  }
}

function createSandboxSpawner(
  settings: SandboxSessionSettings,
  baseEnvironment: Readonly<Record<string, string>>
) {
  const spawn = requireSpawn(settings);
  return (request: SandboxSpawnRequest): Promise<SandboxPipedProcess> => {
    assertSafeSpawnEnvironment(settings, baseEnvironment, request.env);
    return spawn(request.argv, {
      cwd: request.cwd || DEFAULT_SANDBOX_WORKING_DIRECTORY,
      environment: { ...request.env, ...baseEnvironment },
      signal: request.signal
        ? AbortSignal.any([settings.signal, request.signal])
        : settings.signal,
    });
  };
}

export function sandboxSpawn(
  settings: SandboxSessionSettings,
  environment: Readonly<Record<string, string>>
): CliSpawn {
  const spawn = createSandboxSpawner(settings, environment);
  return async (argv, { cwd, env, signal }) =>
    sandboxProcessToCliProcess(await spawn({ argv, cwd, env, signal }));
}

const SANDBOX_CLAUDE_FORWARDED_ENV = [
  "CLAUDE_CODE_PROMPT_CACHE_TTL",
  "MCP_CONNECTION_NONBLOCKING",
] as const;

function sandboxClaudeRuntimeEnv(
  requested: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SANDBOX_CLAUDE_FORWARDED_ENV) {
    const value = requested[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

export function createSandboxClaudeCodeDriver(options?: {
  readonly effort?: "low" | "medium" | "high" | "xhigh" | "max";
  readonly promptCacheTtl?: "5m" | "1h";
}): SandboxDriver {
  return async ({ sandbox, settings }) => {
    const spawn = createSandboxSpawner(settings, sandbox.environment);
    const { createClaudeCodeDriver } = await import(
      "@foundry/models/providers/claude-code"
    );
    return createClaudeCodeDriver({
      agentId: settings.agentId,
      cwd: settings.hostCwd,
      modelId: settings.modelId,
      ...(options?.promptCacheTtl === undefined
        ? {}
        : { promptCacheTtl: options.promptCacheTtl }),
      settings: {
        ...(options?.effort === undefined ? {} : { effort: options.effort }),
        env: { ...sandbox.environment },
        pathToClaudeCodeExecutable: sandbox.executable,
        systemPrompt: settings.instructions
          ? {
              append: settings.instructions,
              preset: "claude_code" as const,
              snapshot: true,
              type: "preset" as const,
            }
          : {
              preset: "claude_code" as const,
              snapshot: true,
              type: "preset" as const,
            },
      },
      spawnClaudeCodeProcess: (request) =>
        prepareSandboxProcess(() =>
          spawn({
            argv: [sandbox.executable, ...request.args],
            cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
            env: sandboxClaudeRuntimeEnv(request.env),
            signal: request.signal,
          })
        ),
    });
  };
}

export const FIRST_PARTY_DRIVERS: {
  readonly [H in CliHarness]: SandboxDriver<SandboxAuth<H>>;
} = {
  "claude-code": createSandboxClaudeCodeDriver(),
  codex: async ({ auth, sandbox, settings }) => {
    const { createCodexDriver } = await import("@foundry/models/drivers/codex");
    return createCodexDriver({
      agentId: settings.agentId,
      binPath: sandbox.executable,
      cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
      env: sandbox.environment,
      instructions: settings.instructions,
      modelId: settings.modelId,
      ...(auth.kind === "chatgpt"
        ? {
            chatgptAuthTokens: auth.tokens,
            refreshChatgptAuthTokens: () =>
              codexSubscriptionTokens(settings.execution?.env),
          }
        : {}),
      spawn: sandboxSpawn(settings, sandbox.environment),
    });
  },
  pi: async ({ sandbox, settings }) => {
    const { createPiDriver } = await import("@foundry/models/drivers/pi");
    return createPiDriver({
      agentId: settings.agentId,
      binPath: sandbox.executable,
      cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
      env: sandbox.environment,
      instructions: settings.instructions,
      modelId: settings.modelId,
      sessionDirectory: `${sandbox.environment.PI_CODING_AGENT_DIR}/sessions`,
      spawn: sandboxSpawn(settings, sandbox.environment),
      async writeExtension(source) {
        const path = `${sandbox.environment.PI_CODING_AGENT_DIR}/foundry-tools.mjs`;
        await settings.container.files.copyIn({
          [path]: new TextEncoder().encode(source),
        });
        return {
          cleanup: async () => {
            await settings.container.commands
              .exec(["rm", "-f", path], {
                environment: TRUSTED_PREPARE_ENVIRONMENT,
              })
              .catch(() => undefined);
          },
          path,
        };
      },
    });
  },
};
