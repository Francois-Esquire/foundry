import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createNodeMcpClient } from "@foundry/agents/node";
import { blobFiles, JsonArtifactStore } from "@foundry/artifacts/node";
import type { Authorization } from "@foundry/authorization";
import {
  isGone,
  processState,
  thisProcess,
} from "@foundry/lib/node/process-identity";
import {
  Artifacts,
  type ContextKey,
  type ContextRuntime,
  type ContextSnapshot,
  type ContextVariable,
  Engine,
  type EngineOptions,
  type ExecutionRuns,
  type ExecutionStore,
  installContextRuntime,
  MemoryArtifactStore,
  MemoryExecutionStore,
  MemoryRunStore,
  MemorySessionStore,
  Models,
  type OwnerLiveness,
  type RunStore,
} from "@foundry.sh/marbles/lib";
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
import { type OpenedEngineStores, openEngineStores } from "./store";
import type { WorkflowRegistry } from "./workflows";

function createAsyncVariable<T>(): ContextVariable<T> {
  const storage = new AsyncLocalStorage<T | undefined>();
  return {
    exit: (work) => storage.run(undefined, work),
    get: () => storage.getStore(),
    run: (value, work) => storage.run(value, work),
  };
}

function createNodeContextRuntime(): ContextRuntime {
  const variables = new Map<ContextKey, ContextVariable<unknown>>();
  return {
    snapshot(): ContextSnapshot {
      const captured = AsyncLocalStorage.snapshot();
      return (work) => captured(work);
    },
    variable<T>(key: ContextKey): ContextVariable<T> {
      let variable = variables.get(key) as ContextVariable<T> | undefined;
      if (variable === undefined) {
        variable = createAsyncVariable<T>();
        variables.set(key, variable as ContextVariable<unknown>);
      }
      return variable;
    },
  };
}

installContextRuntime(createNodeContextRuntime());

const NODE_OWNER_LIVENESS: OwnerLiveness = {
  identity: thisProcess,
  isGone,
  stateOf: processState,
};

class WorksEngineStartError extends Error {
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
  readonly directory?: string;
  readonly executionStore?:
    | ExecutionStore
    | ((store: ExecutionStore) => ExecutionStore);
  readonly models?: Models;
  readonly print?: (line: string) => void;
  readonly runs?: RunStore | ((store: RunStore) => RunStore);
  readonly workflows?: Pick<WorkflowRegistry, "identities">;
}

type EngineAuthorization = EngineOptions["authorization"];

interface RunRequest {
  readonly request: string;
}

export async function startWorksEngine(
  options: WorksEngineOptions = {}
): Promise<WorksExecution> {
  const { directory } = options;
  const print = options.print ?? (() => undefined);
  let openedStores: OpenedEngineStores | undefined;
  try {
    if (directory !== undefined) {
      await mkdir(directory, { mode: 0o700, recursive: true });
      openedStores = await openEngineStores(directory);
    }
    const executionStore = resolveExecutionStore(
      openedStores?.executionStore,
      options.executionStore
    );
    const runs = resolveRunStore(openedStores?.runs, options.runs);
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
      ...(options.authorization === undefined
        ? {}
        : {
            authorization:
              options.authorization as unknown as EngineAuthorization,
          }),
      containers: () =>
        Promise.reject(
          new Error("Borrow Module sandboxes from the Works coordinator")
        ),
      createMcpClient:
        createNodeMcpClient as unknown as EngineOptions["createMcpClient"],
      executionStore,
      liveness: NODE_OWNER_LIVENESS,
      models: options.models ?? new Models(),
      pools: { [SYSTEM_QUEUE]: { limit: Number.POSITIVE_INFINITY } },
      print,
      root: directory ?? tmpdir(),
      ...(runs === undefined ? {} : { runs }),
      sessions: openedStores?.sessions ?? new MemorySessionStore(),
      workspaceId: "foundry-works",
    });
    const execution = new EngineExecution(
      engine,
      options.workflows?.identities() ?? [],
      () => openedStores?.close()
    );
    try {
      await engine.start();
    } catch (error) {
      await engine.dispose().catch(() => undefined);
      openedStores?.close();
      throw error;
    }
    return execution;
  } catch (error) {
    openedStores?.close();
    throw new WorksEngineStartError(
      `The execution engine could not start: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

function resolveExecutionStore(
  durable: ExecutionStore | undefined,
  custom: WorksEngineOptions["executionStore"]
): ExecutionStore {
  const fallback = durable ?? new MemoryExecutionStore();
  if (custom === undefined) {
    return fallback;
  }
  return typeof custom === "function" ? custom(fallback) : custom;
}

function resolveRunStore(
  durable: RunStore | undefined,
  custom: WorksEngineOptions["runs"]
): RunStore | undefined {
  if (custom === undefined) {
    return durable;
  }
  if (typeof custom === "function") {
    return custom(durable ?? new MemoryRunStore());
  }
  return custom;
}

class EngineExecution implements WorksExecution {
  readonly #bodies = new Map<string, RunBody<unknown>>();
  readonly #closeStores: () => void;
  readonly #configuredPools = new Set<string>([SYSTEM_QUEUE]);
  readonly #configuringPools = new Map<string, Promise<void>>();
  readonly #engine: Engine;
  readonly #tasks = new Set<string>();
  readonly runs: ExecutionRuns;

  constructor(
    engine: Engine,
    tasks: readonly string[],
    closeStores: () => void
  ) {
    this.#closeStores = closeStores;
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
        await this.runs.configurePool(pool, { limit: concurrency });
        this.#configuredPools.add(pool);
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
    if (this.#configuredPools.has(name)) {
      return name;
    }
    let configuring = this.#configuringPools.get(name);
    if (!configuring) {
      configuring = this.runs
        .configurePool(name, { limit: MODULE_QUEUE_DEFAULTS[queue.kind] })
        .then(() => {
          this.#configuredPools.add(name);
        })
        .finally(() => {
          this.#configuringPools.delete(name);
        });
      this.#configuringPools.set(name, configuring);
    }
    await configuring;
    return name;
  }

  async close() {
    try {
      await this.#engine.stop();
      await this.#engine.dispose();
    } finally {
      this.#closeStores();
    }
  }
}
