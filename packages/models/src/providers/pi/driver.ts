import {
  type HarnessTurnDriver,
  type RuntimeMode,
  resolveRuntimeMode,
  SessionExpiredError,
  type StreamPart,
  validateHarnessProfile,
} from "@foundry/core/agents";
import { sha256Hex } from "@foundry/lib/digest";
import type { CliProcess, CliSpawn } from "../harness/cli-process";
import { eventStream } from "../harness/event-stream";
import { inputText, record } from "../harness/payload";
import { toolReporter } from "../harness/tool-report";
import { createPiEvents } from "./events";
import {
  isPiSessionExpiredMessage,
  PiRpc,
  PiRpcCommandError,
  PiRpcTimeoutError,
  PiSessionExpiredError,
} from "./rpc";
import { type PiToolDefinition, piExtension, piTools } from "./tools";

export const PI_DEFAULT_MODEL = "anthropic/claude-sonnet-4-5";

const PI_SUPPORTED_RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];

export type PiExtensionFile =
  | string
  | {
      readonly cleanup?: () => Promise<void> | void;
      readonly path: string;
    };

export interface PiDriverOptions {
  agentId: string;
  binPath: string;
  cwd: string;
  env?: Readonly<Record<string, string>>;
  instructions?: string;
  modelId: string;
  nativeTools?: readonly string[];
  persist?: boolean;
  sessionDirectory?: string;
  spawn: CliSpawn;
  writeExtension(source: string): Promise<PiExtensionFile>;
}

const NATIVE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const LATE_KILL_SETTLE_TIMEOUT_MS = 8000;
const ignore = (): void => undefined;

async function waitBounded(
  promise: Promise<void>,
  timeoutMs: number
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, timeoutMs);
  });
  try {
    await Promise.race([promise.then(ignore, ignore), deadline]);
    return !timedOut;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function killSpawnedChildBounded(child: CliProcess): Promise<void> {
  let killPromise: Promise<void>;
  try {
    killPromise = Promise.resolve(child.kill("SIGTERM")).then(ignore, ignore);
  } catch {
    return;
  }
  await waitBounded(killPromise, LATE_KILL_SETTLE_TIMEOUT_MS);
}
const NATIVE_TOOLS = new Set([
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);

function normalizePiStartupError(
  error: unknown,
  params: {
    readonly aborted: boolean;
    readonly hasRpc: boolean;
    readonly resumedSessionId?: string;
    readonly startupPhase: boolean;
    readonly stderrTail: string;
  }
): unknown {
  if (SessionExpiredError.is(error)) {
    return error;
  }
  if (
    !params.startupPhase ||
    params.resumedSessionId === undefined ||
    params.aborted
  ) {
    return error;
  }
  const isStartupExitMismatch =
    params.hasRpc &&
    !(
      error instanceof PiRpcCommandError || error instanceof PiRpcTimeoutError
    ) &&
    isPiSessionExpiredMessage(params.stderrTail, params.resumedSessionId);
  if (error instanceof PiSessionExpiredError || isStartupExitMismatch) {
    return new SessionExpiredError(params.resumedSessionId);
  }
  return error;
}

export function createPiDriver(options: PiDriverOptions): HarnessTurnDriver {
  let active:
    | {
        abort: AbortController;
        cleanup: () => Promise<void>;
        rpc?: PiRpc;
        spawning?: Promise<void>;
      }
    | undefined;
  return {
    capabilities: {
      deferredApprovals: true,
      enforcesApprovalHook: true,
      interruption: true,
      nativeAutoReview: false,
      nativeCodingTools: Boolean(options.nativeTools?.length),
      nativeQuestions: false,
      resume: true,
      steering: true,
      supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
    },
    async close() {
      const current = active;
      current?.abort.abort();
      current?.rpc?.close();
      if (!current) {
        return;
      }
      let spawnCompleted = true;
      try {
        if (current.spawning !== undefined) {
          spawnCompleted = await waitBounded(
            current.spawning,
            LATE_KILL_SETTLE_TIMEOUT_MS
          );
        }
        if (spawnCompleted) {
          current.rpc?.close();
          await current.rpc?.settled.catch(() => undefined);
        }
      } finally {
        if (spawnCompleted) {
          await current.cleanup();
        }
        if (active === current) {
          active = undefined;
        }
      }
    },
    id: "pi",
    async interrupt() {
      active?.abort.abort();
    },
    async run(run) {
      validateHarnessProfile(run.profile);
      if (run.profile.runtimeMode !== undefined) {
        resolveRuntimeMode({
          requested: run.profile.runtimeMode,
          supported: PI_SUPPORTED_RUNTIME_MODES,
        });
      }
      run.signal.throwIfAborted();
      if (active) {
        throw new Error("Pi driver already has an active turn.");
      }
      let extensionCleanup: (() => Promise<void> | void) | undefined;
      let extensionCleanupRequested = false;
      let extensionCleanupTask: Promise<void> | undefined;
      const runCleanup = async (fn: () => Promise<void> | void) => {
        try {
          await fn();
        } catch {
          ignore();
        }
      };
      const registerExtensionCleanup = async (
        fn: (() => Promise<void> | void) | undefined
      ) => {
        if (!fn) {
          return;
        }
        if (extensionCleanupRequested) {
          await runCleanup(fn);
          return;
        }
        extensionCleanup = fn;
      };
      const cleanupExtension = async () => {
        extensionCleanupRequested = true;
        if (extensionCleanupTask !== undefined) {
          await extensionCleanupTask;
          return;
        }
        const fn = extensionCleanup;
        extensionCleanup = undefined;
        if (fn) {
          extensionCleanupTask = runCleanup(fn);
          await extensionCleanupTask;
        }
      };
      const state = {
        abort: new AbortController(),
        cleanup: cleanupExtension,
        rpc: undefined as PiRpc | undefined,
        spawning: undefined as Promise<void> | undefined,
        streamReturned: false as boolean,
      };
      active = state;
      const signal = AbortSignal.any([run.signal, state.abort.signal]);
      const queue = eventStream<StreamPart>();
      let finished = false;
      let cleanupTask: Promise<void> | undefined;
      const reporter = toolReporter(options.agentId, "pi", () => ({
        ...run,
        signal,
      }));
      let events: ReturnType<typeof createPiEvents>;
      const cleanupTurn = (): Promise<void> => {
        cleanupTask ??= (async () => {
          finished = true;
          events.releaseAll();
          queue.close();
          state.rpc?.close();
          state.abort.abort();
          try {
            await state.rpc?.settled.catch(() => undefined);
          } finally {
            if (active === state) {
              active = undefined;
            }
            await cleanupExtension();
          }
        })();
        return cleanupTask;
      };
      const finish = (error?: Error) => {
        if (finished) {
          return;
        }
        finished = true;
        events.releaseAll();
        if (error) {
          queue.push(
            signal.aborted
              ? { reason: "Pi turn interrupted.", type: "abort" }
              : { error, type: "error" }
          );
        }
        queue.close();
        if (state.streamReturned) {
          cleanupTurn().catch(() => undefined);
        }
      };
      events = createPiEvents({
        abortTurn: () => {
          state.rpc?.request("abort").catch(() => undefined);
        },
        agentId: options.agentId,
        close: () => state.rpc?.close(),
        finish,
        nativeTools: options.nativeTools,
        push: queue.push,
        report: reporter.report,
        run: { ...run, signal },
        send: async (message) => {
          await state.rpc?.send(message);
        },
      });
      let startupPhase = true;
      try {
        const prepared = await preparePiLaunch(options, run, signal);
        await registerExtensionCleanup(prepared.cleanup);
        signal.throwIfAborted();
        const spawnDeferred = Promise.withResolvers<void>();
        state.spawning = spawnDeferred.promise;
        try {
          const child = await options.spawn(prepared.argv, {
            cwd: options.cwd,
            env: options.env ?? {},
            signal,
          });
          try {
            state.rpc = new PiRpc(
              child,
              signal,
              async (event) => {
                if (!finished) {
                  await events.receive(event);
                }
              },
              (error) => finish(error)
            );
          } catch (error) {
            await killSpawnedChildBounded(child);
            throw error;
          }
        } finally {
          spawnDeferred.resolve();
        }
        signal.throwIfAborted();
        await startPiTurn(state.rpc, run, () => {
          startupPhase = false;
        });
      } catch (error) {
        const normalized = normalizePiStartupError(error, {
          aborted: signal.aborted,
          hasRpc: state.rpc !== undefined,
          resumedSessionId: run.nativeSessionId,
          startupPhase,
          stderrTail: state.rpc?.stderrTail ?? "",
        });
        await cleanupTurn();
        throw normalized;
      }
      state.streamReturned = true;
      if (finished || signal.aborted) {
        cleanupTurn().catch(() => undefined);
      }
      return {
        [Symbol.asyncIterator](): AsyncIterator<StreamPart> {
          const inner = queue.stream[Symbol.asyncIterator]();
          return {
            async next() {
              try {
                const step = await inner.next();
                if (step.done) {
                  await cleanupTurn();
                }
                return step;
              } catch (error) {
                await cleanupTurn();
                throw error;
              }
            },
            async return(value) {
              await cleanupTurn();
              try {
                return (await inner.return?.(value)) ?? { done: true, value };
              } finally {
                await cleanupTurn();
              }
            },
            async throw(error) {
              await cleanupTurn();
              try {
                return (
                  (await inner.throw?.(error)) ?? {
                    done: true,
                    value: undefined,
                  }
                );
              } finally {
                await cleanupTurn();
              }
            },
          };
        },
      };
    },
    async steer(message) {
      if (!active?.rpc) {
        throw new Error("Pi has no active turn to steer.");
      }
      await active.rpc.request("steer", { message });
    },
  };
}

function piArguments(
  options: PiDriverOptions,
  tools: PiToolDefinition[],
  extension: string,
  nativeId: string
): string[] {
  const names = [
    ...tools.map((tool) => tool.name),
    ...(options.nativeTools ?? []),
  ];
  return [
    options.binPath,
    "--mode",
    "rpc",
    "--model",
    options.modelId,
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-themes",
    "--no-approve",
    "--extension",
    extension,
    ...(names.length
      ? [
          "--tools",
          names.join(","),
          ...(options.nativeTools?.length ? [] : ["--no-builtin-tools"]),
        ]
      : ["--no-tools"]),
    ...(options.persist === false
      ? ["--no-session"]
      : ["--session-id", nativeId]),
    ...(options.sessionDirectory
      ? ["--session-dir", options.sessionDirectory]
      : []),
  ];
}

function validatePiTools(
  tools: PiToolDefinition[],
  native: readonly string[]
): void {
  for (const name of native) {
    if (!NATIVE_TOOLS.has(name) || tools.some((tool) => tool.name === name)) {
      throw new Error(
        "Pi native tools must be known built-ins without host-tool name conflicts."
      );
    }
  }
}

async function preparePiLaunch(
  options: PiDriverOptions,
  run: Parameters<HarnessTurnDriver["run"]>[0],
  signal: AbortSignal
): Promise<{
  readonly argv: string[];
  readonly cleanup?: () => Promise<void> | void;
}> {
  const tools = await piTools(run);
  validatePiTools(tools, options.nativeTools ?? []);
  const [provider] = options.modelId.split("/");
  if (!(provider && options.modelId.includes("/"))) {
    throw new Error("Pi requires a provider/model id.");
  }
  const written = await options.writeExtension(
    piExtension(tools, provider, options.instructions, options.nativeTools)
  );
  const extension = typeof written === "string" ? written : written.path;
  const cleanup = typeof written === "string" ? undefined : written.cleanup;
  try {
    signal.throwIfAborted();
    const nativeId = run.nativeSessionId ?? (await sha256Hex(run.sessionId));
    if (!NATIVE_ID.test(nativeId)) {
      throw new Error("Invalid Pi session id.");
    }
    signal.throwIfAborted();
    return {
      argv: piArguments(options, tools, extension, nativeId),
      cleanup,
    };
  } catch (error) {
    await cleanup?.();
    throw error;
  }
}

async function startPiTurn(
  rpc: PiRpc,
  run: Parameters<HarnessTurnDriver["run"]>[0],
  onStartupComplete: () => void
): Promise<void> {
  const session = record(
    await rpc.request(
      "get_state",
      {},
      run.nativeSessionId === undefined
        ? undefined
        : { resumedSessionId: run.nativeSessionId }
    )
  );
  if (
    run.nativeSessionId !== undefined &&
    isPiSessionExpiredMessage(rpc.stderrTail, run.nativeSessionId)
  ) {
    throw new SessionExpiredError(run.nativeSessionId);
  }
  onStartupComplete();
  if (typeof session.sessionId !== "string") {
    throw new Error("Pi did not return a native session id.");
  }
  await run.onSessionId(session.sessionId);
  const guidance = run.responseFormat
    ? `\n\nReturn only JSON matching this schema: ${JSON.stringify(run.responseFormat.schema)}`
    : "";
  const accepted = record(
    await rpc.request("prompt", {
      message: `${inputText(run.input)}${guidance}`,
    })
  );
  if (accepted.disposition === "handled") {
    throw new Error("Pi handled the input without starting an agent run.");
  }
}
