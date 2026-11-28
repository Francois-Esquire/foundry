import { Readable, Writable } from "node:stream";
import type { CliProcess } from "@foundry/models/drivers/codex";
import {
  DEFAULT_SANDBOX_WORKING_DIRECTORY,
  SandboxError,
  type SandboxPipedProcess,
  type SandboxReadable,
  type SandboxWritable,
} from "@foundry/sandbox";
import { prepareSandboxProcess } from "@foundry/sandbox/node";
import { codexSubscriptionTokens } from "~/host/guest/credentials";
import type { CliHarness } from "~/lib/managers/cli-harnesses";
import type { GuestDriver, SandboxSessionSettings } from "~/lib/sandbox";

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
    kill: (signal) => {
      child.kill(signal);
    },
    stderr: readableFromSandbox(child.stderr),
    stdin: writableFromSandbox(child.stdin),
    stdout: readableFromSandbox(child.stdout),
  };
}

export const FIRST_PARTY_DRIVERS: Readonly<Record<CliHarness, GuestDriver>> = {
  "claude-code": async ({ guest, settings }) => {
    const spawnProcess = requireSpawn(settings);
    const { createClaudeCodeDriver } = await import(
      "@foundry/models/providers/claude-code"
    );
    return createClaudeCodeDriver({
      agentId: settings.agentId,
      cwd: settings.hostCwd,
      modelId: settings.modelId,
      settings: {
        env: { ...guest.environment },
        pathToClaudeCodeExecutable: guest.executable,
        systemPrompt: settings.instructions,
      },
      spawnClaudeCodeProcess: (spawn) =>
        prepareSandboxProcess(() =>
          spawnProcess([guest.executable, ...spawn.args], {
            cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
            environment: guest.environment,
            signal: spawn.signal
              ? AbortSignal.any([settings.signal, spawn.signal])
              : settings.signal,
          })
        ),
    });
  },
  codex: async ({ auth, guest, settings }) => {
    const spawnProcess = requireSpawn(settings);
    const { createCodexDriver } = await import("@foundry/models/drivers/codex");
    return createCodexDriver({
      agentId: settings.agentId,
      binPath: guest.executable,
      cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
      env: guest.environment,
      instructions: settings.instructions,
      modelId: settings.modelId,
      ...(auth.kind === "chatgpt"
        ? {
            chatgptAuthTokens: auth.tokens,
            refreshChatgptAuthTokens: () =>
              codexSubscriptionTokens(settings.execution?.env),
          }
        : {}),
      spawn: async (argv, spawn) =>
        sandboxProcessToCliProcess(
          await spawnProcess(argv, {
            cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
            environment: guest.environment,
            signal: AbortSignal.any([settings.signal, spawn.signal]),
          })
        ),
    });
  },
  pi: async ({ guest, settings }) => {
    const spawnProcess = requireSpawn(settings);
    const { createPiDriver } = await import("@foundry/models/drivers/pi");
    return createPiDriver({
      agentId: settings.agentId,
      binPath: guest.executable,
      cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
      env: guest.environment,
      instructions: settings.instructions,
      modelId: settings.modelId,
      sessionDirectory: `${guest.environment.PI_CODING_AGENT_DIR}/sessions`,
      spawn: async (argv, spawn) =>
        sandboxProcessToCliProcess(
          await spawnProcess(argv, {
            cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
            environment: guest.environment,
            signal: AbortSignal.any([settings.signal, spawn.signal]),
          })
        ),
      async writeExtension(source) {
        const path = `${guest.environment.PI_CODING_AGENT_DIR}/foundry-tools.mjs`;
        await settings.container.files.copyIn({
          [path]: new TextEncoder().encode(source),
        });
        return path;
      },
    });
  },
};
