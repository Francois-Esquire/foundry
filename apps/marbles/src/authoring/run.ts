import {
  enqueueAnyNamed,
  enqueueDefinition,
  invokeNamed,
  runDefinition,
} from "~/authoring/instances";
import type { Enqueued, EnqueueOptions, Runnable } from "~/authoring/lock";
import { ownRun, readingRuntime } from "~/authoring/runtime";
import type { CommandResult, ExecOptions } from "~/lib/commands";
import type { AnyDefinition } from "~/lib/definitions";
import {
  abortActiveRun,
  activeRunArtifact,
  activeRunCwd,
  activeRunId,
  activeRunPath,
  activeRunSandbox,
  activeRunSession,
  activeRunSessionTracker,
  activeRunSignal,
  activeRunStats,
  activeRunWorkspace,
  activeRunWorktree,
  askApproval,
  askQuestion,
  execInRun,
  isInActiveRun,
  pipeRunStream,
  sessionCollectionOf,
  writeRunStream,
} from "~/lib/definitions/context";
import type {
  Ask,
  Run,
  RunArtifact,
  RunStats,
  SandboxHandle,
  SessionCollection,
  SessionRef,
  Stream,
  WorkspaceHandle,
  WorkspaceWorktree,
} from "~/lib/definitions/types";
import type { DomainEvent, Observable } from "~/lib/events/source";
import { observable, RUNS } from "~/lib/events/source";
import type { RunQuery, RunView } from "~/lib/managers/runs";
import type { RunEvent } from "~/lib/runs/records";

export interface RunReads {
  get(runId: string): Promise<RunView | null>;
  list(query?: RunQuery): Promise<readonly RunView[]>;
}

type RunInvokeArgs<R> =
  Record<string, never> extends R ? [input?: R] : [input: R];

type RunEnqueueArgs<R> =
  Record<string, never> extends R
    ? [input?: R, options?: EnqueueOptions]
    : [input: R, options?: EnqueueOptions];

export interface RunApi
  extends Run,
    RunReads,
    Observable<DomainEvent<RunEvent>> {
  enqueue<R, O>(
    target: Runnable<R, O>,
    ...args: RunEnqueueArgs<R>
  ): Promise<Enqueued<O>>;
  enqueue<O = unknown>(
    name: string,
    input?: Record<string, unknown>,
    options?: EnqueueOptions
  ): Promise<Enqueued<O>>;
  invoke<R, O>(target: Runnable<R, O>, ...args: RunInvokeArgs<R>): Promise<O>;
  invoke<O = unknown>(
    name: string,
    input?: Record<string, unknown>
  ): Promise<O>;
}

async function read<T>(
  word: string,
  use: (reads: RunReads) => Promise<T>,
  none: T
): Promise<T> {
  const own = ownRun()?.bindings.runs?.();
  if (own !== undefined) {
    return await use(own);
  }
  const runtime = await readingRuntime(word);
  if (runtime === null) {
    return none;
  }
  return await use({
    get: (runId) => runtime.readRun(runId),
    list: (query) => runtime.readRuns(query),
  });
}

function checkedId(runId: unknown): string {
  if (typeof runId !== "string" || runId.trim() === "") {
    throw new TypeError("run.get(): give it a run id");
  }
  return runId;
}

function isDefinition(value: unknown): value is AnyDefinition {
  if (
    (typeof value !== "function" && typeof value !== "object") ||
    value === null
  ) {
    return false;
  }
  const kind: unknown = Reflect.get(value, "kind");
  return kind === "step" || kind === "workflow";
}

const ask: Ask = Object.freeze({
  approval: askApproval,
  question: askQuestion,
});

const stream: Stream = Object.freeze({
  pipe: pipeRunStream,
  write: writeRunStream,
});

const runSessions: SessionCollection = sessionCollectionOf(
  activeRunSessionTracker
);

const api = {
  abort(reason?: unknown): void {
    abortActiveRun(reason);
  },
  get active(): boolean {
    return isInActiveRun();
  },
  get artifact(): RunArtifact | null {
    return activeRunArtifact();
  },
  ask,
  get cwd(): string | null {
    return activeRunCwd();
  },
  enqueue(
    target: unknown,
    input?: Record<string, unknown>,
    options?: EnqueueOptions
  ): Promise<Enqueued<unknown>> {
    if (typeof target === "string") {
      return enqueueAnyNamed(target, input ?? {}, options);
    }
    if (isDefinition(target)) {
      return enqueueDefinition(
        target,
        input ?? {},
        undefined,
        options
      ) as Promise<Enqueued<unknown>>;
    }
    return Promise.reject(
      new TypeError(
        "run.enqueue(): give it a step, a workflow, or the name of one"
      )
    );
  },
  exec(argv: readonly string[], options?: ExecOptions): Promise<CommandResult> {
    return execInRun(argv, options);
  },
  get(runId: string): Promise<RunView | null> {
    let id: string;
    try {
      id = checkedId(runId);
    } catch (error) {
      return Promise.reject(error);
    }
    return read("run.get()", (reads) => reads.get(id), null);
  },
  get id(): string | null {
    return activeRunId();
  },
  invoke(target: unknown, input?: Record<string, unknown>): Promise<unknown> {
    if (typeof target === "string") {
      return invokeNamed(target, input ?? {});
    }
    if (isDefinition(target)) {
      return runDefinition(target, input ?? {});
    }
    return Promise.reject(
      new TypeError(
        "run.invoke(): give it a step, a workflow, or the name of one"
      )
    );
  },
  list(query?: RunQuery): Promise<readonly RunView[]> {
    return read<readonly RunView[]>(
      "run.list()",
      (reads) => reads.list(query),
      []
    );
  },
  get path(): readonly string[] | null {
    return activeRunPath();
  },
  sandbox(): Promise<SandboxHandle | null> {
    return activeRunSandbox();
  },
  get session(): SessionRef | null {
    return activeRunSession();
  },
  get sessions(): SessionCollection {
    return runSessions;
  },
  get signal(): AbortSignal | null {
    return activeRunSignal();
  },
  get stats(): RunStats {
    return activeRunStats();
  },
  stream,
  get workspace(): WorkspaceHandle | null {
    return activeRunWorkspace();
  },
  get worktree(): WorkspaceWorktree | null {
    return activeRunWorktree();
  },
};

export const run: RunApi = Object.freeze(observable(api, RUNS) as RunApi);
