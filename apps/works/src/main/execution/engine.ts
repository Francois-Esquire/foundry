import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Authorization } from "@foundry/authorization";
import type { AuthorizationStore } from "@foundry/authorization/store";
import {
  Artifacts,
  blobFiles,
  Engine,
  type ExecutionRuns,
  type ExecutionStore,
  JsonArtifactStore,
  MemoryArtifactStore,
  MemoryExecutionStore,
  MemorySessionStore,
  Models,
} from "@foundry.sh/marbles/engine";
import { WORKS_TASKS } from "~/shared/execution";
import {
  type DispatchOptions,
  MODULE_QUEUE_DEFAULTS,
  type ModuleQueue,
  type ModuleQueueKind,
  moduleQueue,
  type RunBody,
  SYSTEM_QUEUE,
  type WorksExecution,
} from "./contract";
import type { WorkflowRegistry } from "./workflows";

export class WorksEngineStartError extends Error {
  override readonly name = "WorksEngineStartError";
}

class AbandonedRequestError extends Error {
  override readonly name = "AbandonedRequest";
  constructor() {
    super("Works quit before this request started, so nothing was changed");
  }
}

export interface WorksEngineOptions {
  readonly authorization?: Authorization;
  readonly authorizationStore?: AuthorizationStore;
  readonly directory?: string;
  readonly executionStore?:
    | ExecutionStore
    | ((store: ExecutionStore) => ExecutionStore);
  readonly models?: Models;
  readonly print?: (line: string) => void;
  readonly workflows?: Pick<WorkflowRegistry, "identities">;
}

interface RunRequest {
  readonly request: string;
}

export async function startWorksEngine(
  options: WorksEngineOptions = {}
): Promise<WorksExecution> {
  const { directory } = options;
  const print = options.print ?? (() => undefined);
  try {
    if (directory !== undefined) {
      await mkdir(directory, { mode: 0o700, recursive: true });
    }
    const executionStore = resolveExecutionStore(
      directory,
      options.executionStore
    );
    const engine = new Engine({
      artifacts:
        directory === undefined
          ? new Artifacts({ store: new MemoryArtifactStore() })
          : new Artifacts({
              files: blobFiles(path.join(directory, "feed", "blobs")),
              store: new JsonArtifactStore({
                path: path.join(directory, "feed", "records.json"),
              }),
            }),
      ...(options.authorizationStore === undefined
        ? {}
        : { authorizationStore: options.authorizationStore }),
      containers: () =>
        Promise.reject(
          new Error("Borrow Module sandboxes from the Works coordinator")
        ),
      ...(executionStore === undefined ? {} : { executionStore }),
      models: options.models ?? new Models(),
      pools: { [SYSTEM_QUEUE]: { limit: Number.POSITIVE_INFINITY } },
      print,
      root: directory ?? tmpdir(),
      sessions: new MemorySessionStore(),
      ...(directory === undefined
        ? {}
        : { state: path.join(directory, "state") }),
      workspaceId: "foundry-works",
    });
    const execution = new EngineExecution(
      engine,
      options.workflows?.identities() ?? []
    );
    try {
      await engine.start();
    } catch (error) {
      await engine.dispose().catch(() => undefined);
      throw error;
    }
    return execution;
  } catch (error) {
    throw new WorksEngineStartError(
      `The execution engine could not start: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

function resolveExecutionStore(
  directory: string | undefined,
  custom: WorksEngineOptions["executionStore"]
): ExecutionStore | undefined {
  if (custom === undefined) {
    return directory === undefined ? new MemoryExecutionStore() : undefined;
  }
  return typeof custom === "function"
    ? custom(new MemoryExecutionStore())
    : custom;
}

class EngineExecution implements WorksExecution {
  readonly #bodies = new Map<string, RunBody<unknown>>();
  readonly #configuredPools = new Set<string>([SYSTEM_QUEUE]);
  readonly #engine: Engine;
  readonly #tasks = new Set<string>();
  readonly runs: ExecutionRuns;

  constructor(engine: Engine, tasks: readonly string[]) {
    this.#engine = engine;
    this.runs = engine.executions;
    for (const name of [...Object.values(WORKS_TASKS), ...tasks]) {
      this.#task(name);
    }
  }

  #task(name: string) {
    if (this.#tasks.has(name)) {
      return;
    }
    this.#tasks.add(name);
    this.#engine.task<RunRequest | undefined, unknown>({
      name,
      pool: SYSTEM_QUEUE,
      run: async (input, context) => {
        const body =
          input?.request === undefined
            ? undefined
            : this.#bodies.get(input.request);
        if (!body) {
          throw new AbandonedRequestError();
        }
        return await body(context);
      },
    });
  }

  cancel(id: string) {
    return this.#engine.cancel(id);
  }

  async configureModuleQueues(
    moduleId: string,
    settings: Partial<Record<ModuleQueueKind, number>>
  ) {
    for (const [kind, concurrency] of Object.entries(settings)) {
      if (concurrency !== undefined) {
        const pool = moduleQueue(moduleId, kind as ModuleQueueKind);
        this.#configuredPools.add(pool);
        await this.runs.configurePool(pool, { limit: concurrency });
      }
    }
  }

  async dispatch<O>(name: string, options: DispatchOptions, body: RunBody<O>) {
    const { result } = await this.launch(name, options, body);
    return await result;
  }

  async launch<O>(name: string, options: DispatchOptions, body: RunBody<O>) {
    const { signal } = options;
    signal?.throwIfAborted();
    this.#task(name);
    const pool =
      options.queue === undefined
        ? SYSTEM_QUEUE
        : await this.#moduleQueue(options.queue);
    const request = randomUUID();
    this.#bodies.set(request, body as RunBody<unknown>);
    const { correlation } = options;
    let launched: Awaited<ReturnType<Engine["launch"]>>;
    try {
      launched = await this.#engine.launch<O>(
        name,
        { request } satisfies RunRequest,
        {
          ...(correlation === undefined ? {} : { correlation }),
          pool,
          ...(options.recordErrorMessage === undefined
            ? {}
            : { recordErrorMessage: options.recordErrorMessage }),
        }
      );
    } catch (error) {
      this.#bodies.delete(request);
      throw error;
    }
    const { id } = launched;
    const cancel = () => {
      this.#engine.cancel(id).catch(() => undefined);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) {
      cancel();
    }
    const result = (launched.result as Promise<O>).finally(() => {
      this.#bodies.delete(request);
      signal?.removeEventListener("abort", cancel);
    });
    return { id, result };
  }

  async #moduleQueue(queue: ModuleQueue): Promise<string> {
    const name = moduleQueue(queue.moduleId, queue.kind);
    if (!this.#configuredPools.has(name)) {
      this.#configuredPools.add(name);
      await this.runs.configurePool(name, {
        limit: MODULE_QUEUE_DEFAULTS[queue.kind],
      });
    }
    return name;
  }

  async close() {
    await this.#engine.stop();
    await this.#engine.dispose();
  }
}
