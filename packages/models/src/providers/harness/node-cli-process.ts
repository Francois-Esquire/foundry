import { type ChildProcess, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { recordManagedProcess } from "@foundry/lib/node/spawn-record";
import type { CliProcess, CliSpawn } from "./cli-process";

const SAFE_INHERITED_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
] as const;

export function resolveSafeProcessEnv(
  configured: Readonly<Record<string, string>> | undefined,
  extraKeys: readonly string[] = []
): Record<string, string> {
  if (configured !== undefined) {
    return { ...configured };
  }
  const allowed =
    extraKeys.length === 0
      ? SAFE_INHERITED_ENV_KEYS
      : [...SAFE_INHERITED_ENV_KEYS, ...extraKeys];
  return Object.fromEntries(
    allowed.flatMap((key) => {
      const value = process.env[key];
      return value === undefined ? [] : [[key, value]];
    })
  );
}

interface NodeCliSpawnOptions {
  readonly baseEnv?: Readonly<Record<string, string>>;
  readonly label?: string;
}

export function nodeCliSpawn(options?: NodeCliSpawnOptions): CliSpawn {
  const label = options?.label ?? "CLI command";
  const baseEnv = options?.baseEnv;
  return async (argv, { cwd, env, signal }) => {
    signal.throwIfAborted();
    const [command, ...args] = argv;
    if (!command) {
      throw new Error(`${label} argv must be non-empty.`);
    }
    const child = spawn(command, args, {
      cwd,
      detached: process.platform !== "win32",
      env: baseEnv ? { ...env, ...baseEnv } : { ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stop = recordManagedProcess(child, { signal });
    const handle = nodeCliProcess(child);
    return {
      ...handle,
      kill: async () => {
        await stop();
      },
    };
  };
}

export function withKillOnce(raw: CliProcess): {
  readonly killOnce: () => Promise<void>;
  readonly process: CliProcess;
} {
  let killPromise: Promise<void> | undefined;
  const killOnce = (): Promise<void> => {
    killPromise ??= Promise.resolve()
      .then(() => raw.kill())
      .catch(() => undefined);
    return killPromise;
  };
  return {
    killOnce,
    process: {
      exited: raw.exited,
      kill: killOnce,
      ...(raw.stderr === undefined ? {} : { stderr: raw.stderr }),
      stdin: raw.stdin,
      stdout: raw.stdout,
    },
  };
}

export async function awaitWithDeadline(
  task: Promise<unknown>,
  timeoutMs: number
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      task.then(
        () => undefined,
        () => undefined
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createTimeoutAbort(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  timeoutMessage: string
): { readonly cleanup: () => void; readonly controller: AbortController } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) {
    onAbort();
  } else {
    signal?.addEventListener("abort", onAbort, { once: true });
  }
  const timer =
    timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs)
      : undefined;
  return {
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
    controller,
  };
}

export function nodeCliProcess(child: ChildProcess): CliProcess {
  if (!(child.stdin && child.stdout)) {
    if (child.listenerCount("error") === 0) {
      child.once("error", () => undefined);
    }
    throw new Error("CLI child process must expose piped stdin and stdout.");
  }
  const exited = new Promise<{
    readonly exitCode: number | null;
    readonly signal: string | null;
  }>((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ exitCode: child.exitCode, signal: child.signalCode });
      return;
    }
    const onExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      child.off("error", onError);
      resolve({ exitCode, signal });
    };
    const onError = (error: Error) => {
      child.off("exit", onExit);
      reject(error);
    };
    child.once("exit", onExit);
    child.once("error", onError);
  });

  return {
    exited,
    kill: (signal) => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal as NodeJS.Signals | undefined);
      }
    },
    ...(child.stderr
      ? {
          stderr: Readable.toWeb(
            child.stderr
          ) as unknown as ReadableStream<Uint8Array>,
        }
      : {}),
    stdin: Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
    stdout: Readable.toWeb(
      child.stdout
    ) as unknown as ReadableStream<Uint8Array>,
  };
}
