import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HarnessTurnDriver } from "@foundry/core/agents";
import { recordGroup } from "@foundry/lib/node/spawn-record";
import {
  type CursorDriverOptions,
  createCursorDriver,
} from "../../drivers/cursor";
import type { CliProcess, CliSpawn } from "../harness/cli-process";
import { nodeCliProcess } from "../harness/node-cli-process";
import { createCursorWorkerServer } from "./worker";

export interface NodeCursorDriverOptions
  extends Omit<CursorDriverOptions, "executable" | "spawn"> {
  readonly executable?: string;
  readonly spawn?: CliSpawn;
}

export function resolveCursorWorkerScriptPath(): string | undefined {
  try {
    const candidate = fileURLToPath(new URL("./worker.ts", import.meta.url));
    return existsSync(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function createInProcessCursorWorkerProcess(
  signal: AbortSignal
): CliProcess {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8");
  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  let buffer = "";
  let closed = false;
  const lineHandlers: ((line: string) => void)[] = [];
  const closeHandlers: (() => void)[] = [];
  const exitDeferred = Promise.withResolvers<{
    readonly exitCode: number | null;
    readonly signal?: string | null;
  }>();

  const triggerClose = () => {
    if (closed) {
      return;
    }
    closed = true;
    for (const handler of closeHandlers) {
      handler();
    }
  };

  signal.addEventListener("abort", triggerClose, { once: true });

  const stdout = new ReadableStream<Uint8Array>({
    cancel: () => {
      triggerClose();
    },
    start: (controller) => {
      stdoutController = controller;
    },
  });

  const stdin = new WritableStream<Uint8Array>({
    abort: () => {
      triggerClose();
    },
    close: () => {
      if (buffer.trim()) {
        for (const handler of lineHandlers) {
          handler(buffer);
        }
        buffer = "";
      }
      triggerClose();
    },
    write: (chunk) => {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) {
          for (const handler of lineHandlers) {
            handler(line);
          }
        }
      }
    },
  });

  const server = createCursorWorkerServer({
    onClose(handler) {
      closeHandlers.push(handler);
    },
    onLine(handler) {
      lineHandlers.push(handler);
    },
    writeLine(line) {
      if (!closed) {
        try {
          stdoutController.enqueue(encoder.encode(`${line}\n`));
        } catch {
          triggerClose();
        }
      }
    },
  });

  server.done.then(
    () => {
      try {
        stdoutController.close();
      } catch {
        triggerClose();
      }
      exitDeferred.resolve({ exitCode: 0, signal: null });
    },
    () => {
      exitDeferred.resolve({ exitCode: 1, signal: null });
    }
  );

  return {
    exited: exitDeferred.promise,
    kill: () => {
      triggerClose();
    },
    stdin,
    stdout,
  };
}

export function defaultCursorWorkerSpawn(): CliSpawn {
  return async (argv, { cwd, env, signal }) => {
    signal.throwIfAborted();
    const [command, ...args] = argv;
    if (!command) {
      throw new Error("Cursor worker argv must be non-empty.");
    }
    if (command === "__foundry_cursor_in_process_worker__") {
      return createInProcessCursorWorkerProcess(signal);
    }
    const child = spawn(command, args, {
      cwd,
      detached: true,
      env: { ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stop = recordGroup(child, { signal });
    const handle = nodeCliProcess(child);
    return {
      ...handle,
      kill: async () => {
        await stop();
      },
    };
  };
}

export function defaultCursorWorkerCommand(): {
  readonly argv: readonly string[];
  readonly executable: string;
} {
  const scriptPath = resolveCursorWorkerScriptPath();
  if (scriptPath !== undefined) {
    return {
      argv: [scriptPath],
      executable: process.execPath,
    };
  }
  return {
    argv: [],
    executable: "__foundry_cursor_in_process_worker__",
  };
}

export function createNodeCursorDriver(
  options: NodeCursorDriverOptions
): HarnessTurnDriver {
  const fallback =
    options.executable === undefined ? defaultCursorWorkerCommand() : undefined;
  return createCursorDriver({
    ...options,
    argv: options.argv ?? fallback?.argv ?? [],
    executable: options.executable ?? fallback?.executable ?? process.execPath,
    spawn: options.spawn ?? defaultCursorWorkerSpawn(),
  });
}
