import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type SessionDatabase,
  SqliteSessionStore,
} from "@foundry/agents/store/sqlite";
import type { Authorization } from "@foundry/authorization";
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
import { createClient } from "@libsql/client";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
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

const AGENT_SESSIONS_DDL = [
  `CREATE TABLE IF NOT EXISTS "agent_sessions" (
    "created_at" integer NOT NULL,
    "id" text NOT NULL,
    "parent_message_id" text,
    "parent_session_id" text,
    "recursion_depth" integer,
    "revision" integer,
    "scope" text NOT NULL,
    "status" text NOT NULL,
    "title" text,
    "updated_at" integer NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE TABLE IF NOT EXISTS "agent_messages" (
    "created_at" integer NOT NULL,
    "id" text NOT NULL,
    "metadata" text,
    "parts" text NOT NULL,
    "position" integer NOT NULL,
    "role" text NOT NULL,
    "scope" text NOT NULL,
    "session_id" text NOT NULL,
    "status" text NOT NULL,
    "summarized" integer,
    "updated_at" integer NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE INDEX IF NOT EXISTS "agent_messages_scope_session_position" ON "agent_messages" ("scope", "session_id", "position")`,
  `CREATE INDEX IF NOT EXISTS "agent_messages_scope_session_summarized_position" ON "agent_messages" ("scope", "session_id", "summarized", "position")`,
] as const;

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
  readonly workflows?: Pick<WorkflowRegistry, "identities">;
}

type EngineOptions = ConstructorParameters<typeof Engine>[0];
type EngineAuthorization = EngineOptions["authorization"];
type EngineSessions = EngineOptions["sessions"];

interface RunRequest {
  readonly request: string;
}

async function openSessionStore(directory: string): Promise<{
  close(): void;
  readonly store: EngineSessions;
}> {
  const client = createClient({
    url: `file:${path.join(directory, "sessions.sqlite")}`,
  });
  const database: SessionDatabase = drizzle(client);
  try {
    for (const statement of AGENT_SESSIONS_DDL) {
      await database.run(sql.raw(statement));
    }
  } catch (error) {
    client.close();
    throw error;
  }
  const store = new SqliteSessionStore({
    database,
    scope: "foundry-works",
  }) as unknown as EngineSessions;
  return {
    close() {
      client.close();
    },
    store,
  };
}

export async function startWorksEngine(
  options: WorksEngineOptions = {}
): Promise<WorksExecution> {
  const { directory } = options;
  const print = options.print ?? (() => undefined);
  let closeSessions: (() => void) | undefined;
  try {
    if (directory !== undefined) {
      await mkdir(directory, { mode: 0o700, recursive: true });
    }
    const executionStore = resolveExecutionStore(
      directory,
      options.executionStore
    );
    const sessions =
      directory === undefined
        ? new MemorySessionStore()
        : await openSessionStore(directory).then((opened) => {
            closeSessions = opened.close;
            return opened.store;
          });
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
      ...(executionStore === undefined ? {} : { executionStore }),
      models: options.models ?? new Models(),
      pools: { [SYSTEM_QUEUE]: { limit: Number.POSITIVE_INFINITY } },
      print,
      root: directory ?? tmpdir(),
      sessions,
      ...(directory === undefined
        ? {}
        : { state: path.join(directory, "state") }),
      workspaceId: "foundry-works",
    });
    const execution = new EngineExecution(
      engine,
      options.workflows?.identities() ?? [],
      closeSessions
    );
    try {
      await engine.start();
    } catch (error) {
      await engine.dispose().catch(() => undefined);
      closeSessions?.();
      throw error;
    }
    return execution;
  } catch (error) {
    closeSessions?.();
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
  readonly #closeSessions: (() => void) | undefined;
  readonly #configuredPools = new Set<string>([SYSTEM_QUEUE]);
  readonly #configuringPools = new Map<string, Promise<void>>();
  readonly #engine: Engine;
  readonly #tasks = new Set<string>();
  readonly runs: ExecutionRuns;

  constructor(
    engine: Engine,
    tasks: readonly string[],
    closeSessions?: () => void
  ) {
    this.#closeSessions = closeSessions;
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
      this.#closeSessions?.();
    }
  }
}
