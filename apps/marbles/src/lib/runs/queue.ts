import type { JsonValue } from "@foundry/lib/json";
import type { ProcessIdentity } from "@foundry/lib/process-identity";
import type {
  ConcurrencyPool,
  Job,
  JobId,
  Links,
  PoolStats,
  Suspension as QueuedSuspension,
  QueueEvent,
  RecoverySummary,
  Run,
  RunId,
  RunOutcome,
  SuspensionId,
} from "@foundry/queue";
import {
  createQueueClient,
  type QueueClient,
  type QueueClientOptions,
  type QueueHandlerContext,
} from "@foundry/queue/client";
import { QueueStore, type QueueStoreService } from "@foundry/queue/store";
import type { ChannelMessage } from "@foundry/workflows/channels";
import type { Runnable } from "@foundry/workflows/definitions";
import type { BaseContext } from "@foundry/workflows/executable";
import { parseSuspensionOccurrenceKey } from "@foundry/workflows/executable";
import { runResultOf, workflowHandler } from "@foundry/workflows/queue-handler";
import type { Step } from "@foundry/workflows/step";
import {
  Workflow,
  type WorkflowResult,
  type WorkflowState,
} from "@foundry/workflows/workflow";
import { Layer } from "effect";
import { isTask } from "~/lib/executions/record";
import type { OwnerLiveness } from "~/lib/recovery/liveness";
import { isRunId, surfaced } from "~/lib/runs/records";
import { storableJson } from "~/lib/shared/json-data";

export interface RunExecution {
  readonly resolutions?: ReadonlyMap<string, JsonValue>;
  readonly runId: string;
}

export type Factory<
  I = unknown,
  O = unknown,
  X extends BaseContext = BaseContext,
> = ReturnType<Step<I, O, X>["factory"]>;

export type RunFactory<
  I = unknown,
  O = unknown,
  X extends BaseContext = BaseContext,
> = (
  input: unknown,
  execution: RunExecution
) => Runnable<I, O, X> | Promise<Runnable<I, O, X>>;

export interface AttachedWorkflow {
  result(): Promise<WorkflowResult<unknown>>;
  readonly root: {
    readonly path: readonly string[];
    readonly signal: AbortSignal;
    subscribe(signal?: AbortSignal): ReadableStream<ChannelMessage>;
  };
  readonly state: WorkflowState;
}

export interface Suspension {
  readonly id: string;
  readonly kind: string;
  readonly request: JsonValue;
  readonly revision: number;
  readonly runId: string;
  readonly status: QueuedSuspension["state"]["kind"];
  readonly stepPath: readonly string[];
}

export interface SubmitOptions {
  readonly idempotencyKey?: string;
  readonly links: Links;
  readonly pool: string;
  readonly runId: string;
}

export interface QueuedRun {
  readonly deduplicated: boolean;
  readonly job: Job;
}

export interface Attempts {
  prepare(name: string, runId: string): Promise<void>;
  started(runId: string, workflow: AttachedWorkflow): void;
}

export type TaskHandler = (context: QueueHandlerContext) => Promise<RunOutcome>;

export interface RunQueueOptions {
  readonly attempts?: Attempts;
  readonly createClient?: (options: QueueClientOptions) => QueueClient;
  readonly leaseTtlMs?: number;
  readonly liveness?: OwnerLiveness;
  readonly pools?: readonly ConcurrencyPool[];
}

type RunSignal = "suspended";

interface Definition {
  disposeAll(): Promise<void>;
  first(input: unknown, runId: string): Promise<void>;
  forget(runId: string): Promise<void>;
  preloadedIds(): readonly string[];
  readonly registered: Promise<void>;
}

const SIGNALS: Partial<Record<QueueEvent["type"], RunSignal>> = {
  "run.suspended": "suspended",
};

const UNWATCHED: Attempts = {
  prepare: () => Promise.resolve(),
  started: () => undefined,
};

const SETTLED_JOBS: ReadonlySet<string> = new Set([
  "complete",
  "failed",
  "cancelled",
]);

const suspensionOf = (suspension: QueuedSuspension): Suspension => ({
  id: suspension.id,
  kind: suspension.kind,
  request: suspension.request,
  revision: suspension.revision,
  runId: suspension.runId,
  status: suspension.state.kind,
  stepPath: parseSuspensionOccurrenceKey(suspension.key)?.stepPath ?? [],
});

const requireRunId = (id: string): RunId => {
  if (!isRunId(id)) {
    throw new TypeError(`"${id}" is not a run id; run ids start with "rn-"`);
  }
  return id;
};

const isSuspensionId = (id: string): id is SuspensionId => id.startsWith("su-");

const surfacing = <T>(call: Promise<T>): Promise<T> =>
  call.catch((error: unknown) => Promise.reject(surfaced(error)));

const latest = (runs: readonly Run[]): Run | undefined =>
  runs.reduce<Run | undefined>(
    (last, run) =>
      last === undefined || run.attempt > last.attempt ? run : last,
    undefined
  );

export class RunQueue {
  readonly instanceId = crypto.randomUUID();
  readonly #attached = new Map<string, AttachedWorkflow>();
  readonly #attempts: Attempts;
  readonly #client: QueueClient;
  readonly #definitions = new Map<string, Definition>();
  readonly #listeners = new Map<RunSignal, Set<(runId: string) => void>>([
    ["suspended", new Set()],
  ]);
  readonly #events = new Set<(event: QueueEvent) => void>();
  readonly #unsubscribe: () => void;

  constructor(store: QueueStoreService, options: RunQueueOptions = {}) {
    this.#attempts = options.attempts ?? UNWATCHED;
    const { liveness } = options;
    const createClient = options.createClient ?? createQueueClient;
    this.#client = createClient({
      instanceId: this.instanceId,
      ...(options.pools === undefined ? {} : { pools: options.pools }),
      ...(options.leaseTtlMs === undefined
        ? {}
        : { leaseTtlMs: options.leaseTtlMs }),
      ...(liveness === undefined
        ? {}
        : { identity: liveness.identity(), isOwnerGone: liveness.isGone }),
      store: Layer.succeed(QueueStore, store),
    });
    this.#unsubscribe = this.#client.subscribe((event) => this.#observe(event));
  }

  register<I, O, X extends BaseContext>(
    name: string,
    factory: RunFactory<I, O, X>
  ): void {
    if (this.#definitions.has(name)) {
      throw new Error(`"${name}" is already registered`);
    }
    const attempts = this.#attempts;
    const first = new Map<string, Runnable<I, O, X>>();
    const attach = (made: Runnable<I, O, X>, runId: string) => {
      const workflow =
        made.kind === "step" ? Workflow.attach(made, made.input) : made;
      workflow.setRunId(runId);
      return workflow;
    };
    const handler = workflowHandler<I, O, X>(
      async (input, { run }) => {
        const ready = first.get(run.id);
        if (ready !== undefined) {
          first.delete(run.id);
          return attach(ready, run.id);
        }
        await attempts.prepare(name, run.id);
        const made = await factory(input, {
          resolutions: await this.#resolved(run.id),
          runId: run.id,
        });
        return attach(made, run.id);
      },
      {
        onFinish: (runId, workflow) => {
          if (this.#attached.get(runId) === workflow) {
            this.#attached.delete(runId);
          }
        },
        onStart: (runId, workflow) => {
          this.#attached.set(runId, workflow);
          attempts.started(runId, workflow);
        },
      }
    );
    const registered = this.#client.register(name, (context) =>
      isTask(context.job)
        ? {
            error: {
              message: `run ${context.run.id} was queued as a task; "${name}" is a workflow now`,
              name: "KindChanged",
            },
            kind: "bailed",
          }
        : handler(context)
    );
    registered.catch(() => undefined);
    this.#definitions.set(name, {
      disposeAll: async () => {
        const pending = [...first.values()];
        first.clear();
        await Promise.allSettled(
          pending.map((entry) => entry.dispose({ abort: false }))
        );
      },
      first: async (input, runId) => {
        const made = await factory(input, { runId });
        const previous = first.get(runId);
        first.set(runId, made);
        if (previous !== undefined && previous !== made) {
          await previous.dispose({ abort: false }).catch(() => undefined);
        }
      },
      forget: async (runId) => {
        const stale = first.get(runId);
        if (stale === undefined) {
          return;
        }
        first.delete(runId);
        await stale.dispose({ abort: false }).catch(() => undefined);
      },
      preloadedIds: () => [...first.keys()],
      registered,
    });
  }

  registerTask(name: string, handler: TaskHandler): Promise<void> {
    return surfacing(this.#client.register(name, handler));
  }

  on(signal: RunSignal, listener: (runId: string) => void): () => void {
    const listeners = this.#listeners.get(signal);
    listeners?.add(listener);
    return () => listeners?.delete(listener);
  }

  subscribe(listener: (event: QueueEvent) => void): () => void {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }

  attached(runId: string): AttachedWorkflow | undefined {
    return this.#attached.get(runId);
  }

  async run(
    name: string,
    input: unknown,
    options: SubmitOptions
  ): Promise<QueuedRun> {
    const runId = requireRunId(options.runId);
    const stored = storableJson(`the input of run ${runId}`, input ?? null);
    const definition = this.#definitions.get(name);
    if (definition === undefined) {
      throw new Error(`Definition "${name}" is not registered`);
    }
    await definition.registered;
    await this.#prunePreloaded();
    await definition.first(input, runId);
    try {
      const job = await this.submit(name, stored, options);
      const deduplicated =
        options.idempotencyKey !== undefined &&
        (await this.getRun(runId)) === undefined;
      if (deduplicated) {
        await definition.forget(runId);
      }
      return { deduplicated, job };
    } catch (error) {
      await definition.forget(runId);
      throw error;
    }
  }

  submit(name: string, input: JsonValue, options: SubmitOptions): Promise<Job> {
    return surfacing(
      this.#client.submit({
        handler: { name },
        input,
        links: options.links,
        ...(options.idempotencyKey === undefined
          ? {}
          : { policy: { idempotencyKey: options.idempotencyKey } }),
        pool: options.pool,
        runId: requireRunId(options.runId),
      })
    );
  }

  pools(): Promise<readonly PoolStats[]> {
    return surfacing(this.#client.pools());
  }

  configurePool(pool: ConcurrencyPool): Promise<void> {
    return surfacing(this.#client.configurePool(pool));
  }

  getJob(id: JobId): Promise<Job | undefined> {
    return surfacing(this.#client.getJob(id));
  }

  getRun(id: string): Promise<Run | undefined> {
    return isRunId(id)
      ? surfacing(this.#client.getRun(id))
      : Promise.resolve(undefined);
  }

  listJobs(filter?: {
    readonly idempotencyKey?: string;
  }): Promise<readonly Job[]> {
    return surfacing(this.#client.listJobs(filter));
  }

  listRuns(filter?: { readonly jobId?: JobId }): Promise<readonly Run[]> {
    return surfacing(this.#client.listRuns(filter));
  }

  awaitJob(id: JobId): Promise<Job> {
    return surfacing(this.#client.awaitJob(id));
  }

  async settled(runId: string): Promise<WorkflowResult<unknown>> {
    const run = await this.getRun(requireRunId(runId));
    if (run === undefined) {
      throw new Error(`Run ${runId} is not stored`);
    }
    const job = await this.awaitJob(run.jobId);
    await this.#forgetPreloaded(runId);
    const last = latest(await this.listRuns({ jobId: job.id }));
    return last === undefined ? { status: "cancelled" } : runResultOf(last);
  }

  async hasSettled(runId: string): Promise<boolean> {
    const run = await this.getRun(runId);
    const job = run && (await this.getJob(run.jobId));
    return job === undefined || SETTLED_JOBS.has(job.state.kind);
  }

  async stateOf(runId: string): Promise<Run["state"]["kind"] | undefined> {
    return (await this.getRun(runId))?.state.kind;
  }

  async cancelRun(runId: string, reason?: string): Promise<void> {
    if (isRunId(runId)) {
      await surfacing(this.#client.cancel(runId, reason));
      await this.#forgetPreloaded(runId);
    }
  }

  removeJob(id: JobId): Promise<void> {
    return surfacing(this.#client.removeJob(id));
  }

  async suspensions(query: {
    readonly kind?: string;
    readonly runId: string;
  }): Promise<readonly Suspension[]> {
    if (!isRunId(query.runId)) {
      return [];
    }
    const pending = await surfacing(
      this.#client.listSuspensions({
        runId: query.runId,
        state: "pending",
      })
    );
    return pending
      .filter(
        (suspension) =>
          query.kind === undefined || suspension.kind === query.kind
      )
      .map(suspensionOf);
  }

  async suspension(id: string): Promise<Suspension | undefined> {
    const suspension = isSuspensionId(id)
      ? await surfacing(this.#client.getSuspension(id))
      : undefined;
    return suspension && suspensionOf(suspension);
  }

  async resolve(
    id: string,
    value: JsonValue,
    options: { readonly expectedRevision: number }
  ): Promise<void> {
    if (!isSuspensionId(id)) {
      throw new TypeError(`"${id}" is not a suspension id`);
    }
    await surfacing(this.#client.resolveSuspension(id, value, options));
  }

  pause(): Promise<void> {
    return this.#client.pause();
  }

  resume(): Promise<void> {
    return this.#client.resume();
  }

  recover(): Promise<RecoverySummary> {
    return surfacing(this.#client.recover());
  }

  async retire(successor?: ProcessIdentity): Promise<readonly RunId[]> {
    const handed = await surfacing(this.#client.retire(successor));
    await Promise.all(handed.map((runId) => this.#forgetPreloaded(runId)));
    return handed;
  }

  drain(graceMs?: number): Promise<void> {
    return this.#client.drain(graceMs);
  }

  async stop(): Promise<void> {
    this.#unsubscribe();
    await Promise.all(
      [...this.#definitions.values()].map((definition) =>
        definition.disposeAll()
      )
    );
    await this.#client.dispose();
  }

  async #resolved(runId: RunId): Promise<ReadonlyMap<string, JsonValue>> {
    const resolved = await surfacing(
      this.#client.listSuspensions({ runId, state: "resolved" })
    );
    return new Map(
      resolved.flatMap((suspension) =>
        suspension.state.kind === "resolved"
          ? [[suspension.key, suspension.state.value] as const]
          : []
      )
    );
  }

  async #forgetPreloaded(runId: string): Promise<void> {
    await Promise.all(
      [...this.#definitions.values()].map((definition) =>
        definition.forget(runId)
      )
    );
  }

  async #prunePreloaded(): Promise<void> {
    const staleIds = new Set<string>();
    for (const definition of this.#definitions.values()) {
      for (const runId of definition.preloadedIds()) {
        staleIds.add(runId);
      }
    }
    if (staleIds.size === 0) {
      return;
    }
    await Promise.all(
      [...staleIds].map(async (runId) => {
        const stored = await this.getRun(runId).catch(() => undefined);
        if (stored === undefined || stored.state.kind !== "queued") {
          await this.#forgetPreloaded(runId);
        }
      })
    );
  }

  #observe(event: QueueEvent): void {
    if (event.type === "job.removed") {
      for (const runId of event.runIds) {
        this.#forgetPreloaded(runId).catch(() => undefined);
      }
    } else if (
      event.type === "run.started" ||
      event.type === "run.cancelled" ||
      event.type === "run.completed" ||
      event.type === "run.failed" ||
      event.type === "run.handed_over" ||
      event.type === "run.interrupted"
    ) {
      this.#forgetPreloaded(event.run.id).catch(() => undefined);
    }
    for (const listener of this.#events) {
      listener(event);
    }
    const signal = SIGNALS[event.type];
    if (signal === undefined || !("run" in event)) {
      return;
    }
    for (const listener of this.#listeners.get(signal) ?? []) {
      listener(event.run.id);
    }
  }
}
