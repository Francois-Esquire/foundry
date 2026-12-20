import type { JsonValue } from "@foundry/lib/json";
import {
  type ProcessIdentity,
  sameProcess,
} from "@foundry/lib/process-identity";
import type {
  ConcurrencyPool,
  Job,
  JobId,
  QueueEvent,
  Run,
  RunEntry,
  RunId,
} from "@foundry/queue";
import type { QueueStoreService } from "@foundry/queue/store";
import type {
  ExecutionAnnex,
  ExecutionObservation,
  ExecutionRun,
  ExecutionRuns,
  ExecutionSubscription,
  PoolConfig,
  PoolStats,
  RetentionGap,
} from "~/lib/executions/record";
import {
  annexOf,
  bySequence,
  executionOf,
  now,
  withObservation,
} from "~/lib/executions/record";
import { SETTLED_EXECUTION_STATUSES } from "~/lib/executions/statuses";
import type { ExecutionStore } from "~/lib/executions/store";
import { storedObservation, storedProgress } from "~/lib/executions/store";
import { PORTABLE_OWNER_LIVENESS } from "~/lib/recovery/liveness";
import { DURABLE_SOURCE } from "~/lib/runs/durable";
import type { RunQueue } from "~/lib/runs/queue";
import { isRunId, runStoreEffect } from "~/lib/runs/records";
import { openRunStore, type RunStore } from "~/lib/runs/store";

export type {
  ExecutionObservation,
  ExecutionRun,
  ExecutionRuns,
  ExecutionSubscription,
  ExecutionUsage,
  HostObservation,
  ModelTurnObservation,
  ObservationStatus,
  PoolConfig,
  PoolStats,
  RetentionGap,
  ToolCallObservation,
} from "~/lib/executions/record";

type QueueReads = Pick<
  RunQueue,
  | "configurePool"
  | "pools"
  | "instanceId"
  | "awaitJob"
  | "getJob"
  | "getRun"
  | "deleteJob"
  | "listJobs"
  | "listRuns"
  | "subscribe"
>;

type QueueEntryStore = Pick<QueueStoreService, "commit" | "listRunEntries">;

interface Known {
  readonly job: Job;
  readonly run: Run;
}

export interface ExecutionsOptions {
  readonly ownerIdentity?: () => ProcessIdentity;
  readonly pools?: Readonly<Record<string, PoolConfig>>;
  readonly removed?: (run: ExecutionRun) => Promise<void> | void;
  readonly store: ExecutionStore;
  readonly warn: (line: string) => void;
}

function ownedBy(
  run: Run,
  instanceId: string | undefined,
  ownerIdentity: () => ProcessIdentity
): boolean {
  if (run.state.kind === "running") {
    return run.state.lease.owner.instanceId === instanceId;
  }
  if (run.state.kind !== "queued" || run.state.owner === undefined) {
    return false;
  }
  const { owner } = run.state;
  return owner.instanceId === undefined
    ? sameProcess(owner, ownerIdentity())
    : owner.instanceId === instanceId;
}

interface LiveProgress {
  readonly revision: number;
  readonly updatedAt: string;
  readonly value: JsonValue;
}

export class Executions implements ExecutionRuns {
  readonly #ownerIdentity: () => ProcessIdentity;
  readonly #store: ExecutionStore;
  readonly #warn: (line: string) => void;
  readonly #removed: (run: ExecutionRun) => Promise<void> | void;
  readonly #initial = new Map<string, ConcurrencyPool>();
  readonly #known = new Map<string, Known>();
  readonly #runOf = new Map<JobId, string>();
  readonly #submitted = new Map<JobId, Job>();
  readonly #entries = new Map<string, ExecutionAnnex>();
  readonly #progress = new Map<string, LiveProgress>();
  readonly #records = new Map<string, ExecutionRun>();
  readonly #listeners = new Set<(run: ExecutionRun) => void>();
  readonly #settling = new Map<string, PromiseWithResolvers<ExecutionRun>>();
  readonly #awaiting = new Set<string>();
  #gaps = new Map<string, RetentionGap>();
  #entryStore: QueueEntryStore | undefined;
  #queue: QueueReads | undefined;
  #unsubscribe: (() => void) | undefined;
  #writes: Promise<unknown> = Promise.resolve();

  constructor(options: ExecutionsOptions) {
    this.#ownerIdentity =
      options.ownerIdentity ?? PORTABLE_OWNER_LIVENESS.identity;
    this.#store = options.store;
    this.#warn = options.warn;
    this.#removed = options.removed ?? (() => undefined);
    for (const [name, config] of Object.entries(options.pools ?? {})) {
      this.#initial.set(name, {
        limit: typeof config === "number" ? config : config.limit,
        name,
        state: "active",
      });
    }
  }

  async configurePool(pool: string, config: PoolConfig): Promise<void> {
    const configured: ConcurrencyPool = {
      limit: typeof config === "number" ? config : config.limit,
      name: pool,
      state: "active",
    };
    if (this.#queue === undefined) {
      this.#initial.set(pool, configured);
    } else {
      await this.#queue.configurePool(configured);
    }
  }

  initialPools(): readonly ConcurrencyPool[] {
    return [...this.#initial.values()];
  }

  pools(): Promise<readonly PoolStats[]> {
    return this.#queue?.pools() ?? Promise.resolve([]);
  }

  attach(queue: QueueReads, entryStore?: QueueEntryStore): void {
    this.#queue = queue;
    this.#entryStore = entryStore;
    this.#unsubscribe = queue.subscribe((event) => this.#learnEvent(event));
  }

  detach(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#entryStore = undefined;
  }

  async load(): Promise<void> {
    const queue = this.#queue;
    if (queue === undefined) {
      return;
    }
    const existing = new Set(this.#records.keys());
    const [gaps, jobs, runs] = await Promise.all([
      this.#store.gaps(),
      queue.listJobs(),
      queue.listRuns(),
    ]);
    this.#gaps = gapsOf(gaps);
    const byId = new Map(jobs.map((job) => [job.id, job]));
    const paired = runs.flatMap((run) => {
      const job = byId.get(run.jobId);
      return job === undefined ? [] : [{ job, run }];
    });
    const entryStore = this.#entryStore;
    const entriesList = await Promise.all(
      paired.map(({ run }) =>
        entryStore === undefined
          ? Promise.resolve<readonly RunEntry[]>([])
          : runStoreEffect(entryStore.listRunEntries(run.id))
      )
    );
    const seen = new Set<string>();
    for (const [index, { job, run }] of paired.entries()) {
      seen.add(run.id);
      const parsed = this.#parsed(run.id, entriesList[index] ?? []);
      if (
        parsed !== undefined &&
        parsed.revision > (this.#entries.get(run.id)?.revision ?? -1)
      ) {
        this.#entries.set(run.id, parsed);
      }
      this.#learn(job, run);
    }
    for (const id of existing) {
      if (!seen.has(id)) {
        this.#forget(id);
      }
    }
  }

  get(id: string): ExecutionRun | undefined {
    return this.#records.get(id);
  }

  owned(): readonly ExecutionRun[] {
    const instanceId = this.#queue?.instanceId;
    return [...this.#known.values()]
      .filter((known) => ownedBy(known.run, instanceId, this.#ownerIdentity))
      .flatMap((known) => this.#records.get(known.run.id) ?? [])
      .sort(bySequence);
  }

  list(): readonly ExecutionRun[] {
    return [...this.#records.values()].sort(bySequence);
  }

  gaps(): readonly RetentionGap[] {
    return [...this.#gaps.values()];
  }

  async flush(): Promise<void> {
    await this.#writes;
  }

  settled(id: string): Promise<ExecutionRun> {
    const known = this.#records.get(id);
    if (known !== undefined && SETTLED_EXECUTION_STATUSES.has(known.status)) {
      return Promise.resolve(known);
    }
    const pending = this.#settling.get(id);
    if (pending !== undefined) {
      return pending.promise;
    }
    const waiting = Promise.withResolvers<ExecutionRun>();
    this.#settling.set(id, waiting);
    this.#watchEnd(id);
    return waiting.promise;
  }

  #watchEnd(id: string): void {
    if (this.#awaiting.has(id)) {
      return;
    }
    this.#awaiting.add(id);
    this.#awaitEnd(id)
      .catch((error: unknown) => {
        const waiting = this.#settling.get(id);
        this.#settling.delete(id);
        waiting?.reject(error);
      })
      .finally(() => this.#awaiting.delete(id));
  }

  async #awaitEnd(id: string): Promise<void> {
    const queue = this.#queue;
    if (queue === undefined) {
      return;
    }
    const run = this.#known.get(id)?.run ?? (await queue.getRun(id));
    if (run === undefined) {
      throw new Error(`run ${id} is not stored`);
    }
    const job = await queue.awaitJob(run.jobId);
    await this.refresh(id);
    const waiting = this.#settling.get(id);
    if (waiting === undefined) {
      return;
    }
    const last = this.#records.get(this.#runOf.get(job.id) ?? id);
    if (last === undefined || !SETTLED_EXECUTION_STATUSES.has(last.status)) {
      throw new Error(`run ${id} ended without a settled record`);
    }
    this.#settling.delete(id);
    waiting.resolve(last);
  }

  async peek(id: string): Promise<ExecutionRun | undefined> {
    await this.refresh(id);
    return this.#records.get(id);
  }

  async refresh(id: string): Promise<void> {
    const queue = this.#queue;
    if (queue === undefined) {
      return;
    }
    const entryStore = this.#entryStore;
    const [run, entries] = await Promise.all([
      queue.getRun(id),
      entryStore !== undefined && isRunId(id)
        ? runStoreEffect(entryStore.listRunEntries(id))
        : Promise.resolve<readonly RunEntry[]>([]),
    ]);
    const job = run && (await queue.getJob(run.jobId));
    if (run === undefined || job === undefined) {
      this.#forget(id);
      return;
    }
    const parsed = this.#parsed(id, entries);
    if (
      parsed !== undefined &&
      parsed.revision > (this.#entries.get(id)?.revision ?? -1)
    ) {
      this.#entries.set(id, parsed);
    }
    this.#learn(job, run);
  }

  watch(listener: (run: ExecutionRun) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async subscribe(
    listener: (run: ExecutionRun) => void
  ): Promise<ExecutionSubscription> {
    this.#listeners.add(listener);
    try {
      await this.load();
    } catch (error) {
      this.#warn(`[state] executions not refreshed: ${String(error)}`);
    }
    return {
      snapshot: this.list(),
      unsubscribe: () => {
        this.#listeners.delete(listener);
      },
    };
  }

  progress(id: string, value: JsonValue): void {
    if (!this.#open(id)) {
      return;
    }
    let progress: JsonValue;
    try {
      progress = storedProgress(id, value);
    } catch (error) {
      this.#warn(
        `[state] execution ${id} progress not saved: ${String(error)}`
      );
      return;
    }
    const before = this.#progress.get(id);
    this.#progress.set(id, {
      revision: (before?.revision ?? 0) + 1,
      updatedAt: now(),
      value: progress,
    });
    this.#republish(id);
  }

  observe(
    id: string,
    observation: ExecutionObservation,
    options?: { readonly keepStart?: boolean }
  ): Promise<boolean> {
    if (!this.#open(id)) {
      return Promise.resolve(false);
    }
    let stored: ExecutionObservation;
    try {
      stored = storedObservation(id, observation);
    } catch (error) {
      this.#warn(
        `[state] execution ${id} observation not saved: ${String(error)}`
      );
      return Promise.resolve(false);
    }
    return this.#persist(async () => {
      if (!this.#open(id)) {
        return false;
      }
      const entryStore = this.#entryStore;
      if (entryStore === undefined || !isRunId(id)) {
        return false;
      }
      const previous = this.#entries.get(id);
      const observations = withObservation(
        previous?.observations ?? [],
        stored,
        options?.keepStart ?? false
      );
      const written = observations.at(-1) ?? stored;
      await runStoreEffect(
        entryStore.commit({
          runEntries: [
            {
              body: written as unknown as JsonValue,
              entryId: written.id,
              runId: id,
            },
          ],
        })
      );
      this.#entries.set(id, {
        id,
        observations,
        revision: (previous?.revision ?? 0) + 1,
        updatedAt: now(),
      });
      this.#republish(id);
      return true;
    }).catch((error: unknown) => {
      this.#warn(
        `[state] execution ${id} observation not saved: ${String(error)}`
      );
      return false;
    });
  }

  #open(id: string): boolean {
    const run = this.#records.get(id);
    return run !== undefined && !SETTLED_EXECUTION_STATUSES.has(run.status);
  }

  async prune(
    ids: Iterable<string>,
    scopeOf: (run: ExecutionRun) => string
  ): Promise<readonly ExecutionRun[]> {
    const queue = this.#queue;
    if (queue === undefined) {
      return [];
    }
    const removed: ExecutionRun[] = [];
    for (const id of new Set(ids)) {
      const run = await this.peek(id);
      if (!(run && SETTLED_EXECUTION_STATUSES.has(run.status))) {
        continue;
      }
      const job = await queue.getJob(run.jobId as JobId);
      if (job?.links.source === DURABLE_SOURCE) {
        continue;
      }
      try {
        await this.#removed(run);
        await queue.deleteJob(run.jobId as JobId);
        removed.push(run);
      } catch (error) {
        if (!removedElsewhere(error)) {
          this.#warn(`[state] run ${run.id} not removed: ${String(error)}`);
        }
      }
    }
    if (removed.length === 0) {
      return [];
    }
    const gaps = await this.#persist(() =>
      this.#store.remove(
        removed.map((run) => run.id),
        removed.map((run) => ({
          scope: scopeOf(run),
          through: run.timestamps.settledAt ?? run.timestamps.updatedAt,
        })),
        now()
      )
    );
    this.#gaps = gapsOf(gaps);
    for (const run of removed) {
      this.#forget(run.id);
    }
    return removed;
  }

  #parsed(
    id: string,
    entries: readonly RunEntry[]
  ): ExecutionAnnex | undefined {
    return annexOf(entries, (count) =>
      this.#warn(
        `[state] skipped ${String(count)} unreadable observation(s) in executions/${id}`
      )
    );
  }

  #learnEvent(event: QueueEvent): void {
    if (event.type === "job.removed") {
      for (const runId of event.runIds) {
        this.#forget(runId);
      }
      return;
    }
    if ("job" in event) {
      const runId = this.#runOf.get(event.job.id);
      const known = runId === undefined ? undefined : this.#known.get(runId);
      if (known === undefined && event.type === "job.submitted") {
        this.#submitted.set(event.job.id, event.job);
      } else if (known !== undefined) {
        this.#learn(event.job, known.run);
      }
      return;
    }
    if (!("run" in event)) {
      return;
    }
    const { run } = event;
    const job = this.#known.get(run.id)?.job ?? this.#submitted.get(run.jobId);
    if (job !== undefined) {
      this.#submitted.delete(run.jobId);
      this.#learn(job, run);
      return;
    }
    this.#queue
      ?.getJob(run.jobId)
      .then((found) => found && this.#learn(found, run))
      .catch((error: unknown) =>
        this.#warn(`[state] execution ${run.id} not read: ${String(error)}`)
      );
  }

  #learn(job: Job, run: Run): void {
    const latest = this.#known.get(run.id);
    if (latest !== undefined && latest.run.revision > run.revision) {
      return;
    }

    const first = this.#runOf.get(job.id);
    if (first !== undefined && first !== run.id) {
      const current = this.#known.get(first)?.run;
      if (current !== undefined && current.attempt > run.attempt) {
        return;
      }
      this.#drop(first);
    }
    this.#known.set(run.id, { job, run });
    this.#runOf.set(job.id, run.id);
    const record = executionOf(job, run, this.#annexOf(run.id));
    const known = this.#records.get(run.id);
    if (known === undefined || record.revision > known.revision) {
      this.#publish(record);
    }
  }

  #annexOf(id: string): ExecutionAnnex | undefined {
    const entries = this.#entries.get(id);
    const progress = this.#progress.get(id);
    if (entries === undefined && progress === undefined) {
      return undefined;
    }
    const updatedAt = latestStamp(entries?.updatedAt, progress?.updatedAt);
    return {
      id,
      observations: entries?.observations ?? [],
      ...(progress === undefined ? {} : { progress: progress.value }),
      revision: (entries?.revision ?? 0) + (progress?.revision ?? 0),
      ...(updatedAt === undefined ? {} : { updatedAt }),
    };
  }

  #republish(id: string): void {
    const known = this.#known.get(id);
    if (known !== undefined) {
      this.#publish(executionOf(known.job, known.run, this.#annexOf(id)));
    }
  }

  #forget(id: string): void {
    this.#drop(id);
    const waiting = this.#settling.get(id);
    if (waiting !== undefined) {
      this.#settling.delete(id);
      waiting.reject(new Error(`run ${id} was removed before it settled`));
    }
  }

  #drop(id: string): void {
    const known = this.#known.get(id);
    if (known !== undefined && this.#runOf.get(known.job.id) === id) {
      this.#runOf.delete(known.job.id);
    }
    this.#known.delete(id);
    this.#records.delete(id);
    this.#entries.delete(id);
    this.#progress.delete(id);
  }

  #publish(run: ExecutionRun): void {
    this.#records.set(run.id, run);
    if (SETTLED_EXECUTION_STATUSES.has(run.status)) {
      this.#settling.get(run.id)?.resolve(run);
      this.#settling.delete(run.id);
    }
    for (const listener of this.#listeners) {
      try {
        listener(run);
      } catch (error) {
        this.#warn(`[executions] a subscriber failed: ${String(error)}`);
      }
    }
  }

  #persist<T>(write: () => Promise<T>): Promise<T> {
    const landing = this.#writes.then(write);
    this.#writes = landing.catch(() => undefined);
    return landing;
  }
}

function latestStamp(
  first: string | undefined,
  second: string | undefined
): string | undefined {
  if (first === undefined) {
    return second;
  }
  if (second === undefined) {
    return first;
  }
  return first > second ? first : second;
}

function gapsOf(gaps: readonly RetentionGap[]): Map<string, RetentionGap> {
  return new Map(gaps.map((gap) => [gap.scope, gap]));
}

function removedElsewhere(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "JobNotFoundError"
  );
}

export async function readExecutionFromStores(
  runStore: Pick<RunStore, "open">,
  id: string
): Promise<ExecutionRun | null> {
  const queue = await openRunStore(runStore, () => undefined);
  const [run, entries] = await Promise.all([
    runStoreEffect(queue.getRun(id as RunId)),
    isRunId(id)
      ? runStoreEffect(queue.listRunEntries(id))
      : Promise.resolve<readonly RunEntry[]>([]),
  ]);
  if (run === undefined) {
    return null;
  }
  const job = await runStoreEffect(queue.getJob(run.jobId));
  if (job === undefined) {
    return null;
  }
  return executionOf(job, run, annexOf(entries));
}
