import type { CliProcess } from "@foundry/models/drivers/codex";
import {
  DEFAULT_SANDBOX_WORKING_DIRECTORY,
  SandboxError,
  type SandboxPipedProcess,
  type SandboxReadable,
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

function readableFromSandbox(
  stream: SandboxReadable
): ReadableStream<Uint8Array> {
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

function sandboxProcessToCliProcess(child: SandboxPipedProcess): CliProcess {
  const on: NonNullable<CliProcess["on"]> = (
    event: "exit" | "error",
    listener:
      | ((code: number | null, signal: string | null) => void)
      | ((error: Error) => void)
  ) => {
    if (event === "exit") {
      child.on(
        "exit",
        listener as (code: number | null, signal: string | null) => void
      );
    } else {
      child.on("error", listener as (error: Error) => void);
    }
  };
  return {
    exited: child.exited.then(({ exitCode }) => ({ code: exitCode })),
    kill: (signal) => child.kill(signal),
    on,
    stderr: readableFromSandbox(child.stderr),
    stdin: new WritableStream<Uint8Array>({
      abort(reason) {
        child.stdin.destroy(
          reason instanceof Error ? reason : new Error(String(reason))
        );
      },
      close() {
        child.stdin.end();
      },
      write(chunk) {
        child.stdin.write(chunk);
      },
    }),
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
