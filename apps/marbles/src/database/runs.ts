import { SqliteEvents } from "@foundry/events/binding/sqlite";
import {
  type Job,
  type QueueEvent,
  type RunId,
  StoreError,
} from "@foundry/queue";
import type { QueueStoreService, QueueWrite } from "@foundry/queue/store";
import type { QueueTransaction } from "@foundry/queue/store/sqlite";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { queueJobs, queueRuns } from "@foundry/queue/store/tables";
import { and, eq, ne } from "drizzle-orm";
import { Effect } from "effect";
import { asBusy } from "~/database/busy";
import { ChangeRecorder } from "~/database/changes";
import { inList } from "~/database/lists";

import type { StoreDatabase } from "~/database/types";
import { RecordsGate } from "~/lib/events/records-gate";
import { RUNS, sourceKey } from "~/lib/events/source";
import { isTask } from "~/lib/executions/record";
import { runEventsOf } from "~/lib/runs/records";
import type { RecordedScope } from "~/lib/runs/scope";
import {
  gatedQueueStore,
  type RunStore,
  readRecordedScope,
  type StoredScope,
  withRecordedScopes,
} from "~/lib/runs/store";

const RUNS_KEY = sourceKey(RUNS) ?? "runs";

export interface DatabaseRunStoreOptions {
  readonly changes?: ChangeRecorder;
  readonly database: StoreDatabase;
  readonly scope: string;
}

export class DatabaseRunStore implements RunStore {
  readonly durable = true;
  readonly #database: StoreDatabase;
  readonly #scope: string;
  readonly #changes: ChangeRecorder;
  readonly #gate = new RecordsGate("the run store is closed");

  constructor(options: DatabaseRunStoreOptions) {
    this.#database = options.database;
    this.#scope = options.scope;
    this.#changes = options.changes ?? new ChangeRecorder(options.scope);
  }

  close(): Promise<void> {
    return this.#gate.close();
  }

  open(
    recorded: (runId: string) => RecordedScope | undefined
  ): Promise<QueueStoreService> {
    const database = this.#database;
    const scope = this.#scope;
    const events = new SqliteEvents(RUNS_KEY, {
      database,
      events: this.#changes.bind(database),
      scope,
    });
    const store = makeSqliteQueueStore({
      database,
      onCommit: async (transaction, write) => {
        const ids = write.runs?.map((run) => run.id);
        if (ids?.length) {
          const [collision] = await transaction
            .select({ id: queueRuns.id })
            .from(queueRuns)
            .where(and(inList(queueRuns.id, ids), ne(queueRuns.scope, scope)))
            .limit(1);
          if (collision) {
            throw new Error(
              `Run "${collision.id}" already has an output journal in another workspace`
            );
          }
        }
        const jobs = await this.#loadJobs(transaction, write);
        await events.record(
          transaction,
          runEventsOf(this.#workflowEvents(write, jobs))
        );
      },
      scope: this.#scope,
    });
    return this.#call(() => {
      const gated = gatedQueueStore(store, (call) => this.#call(call));
      return Promise.resolve({
        ...gated,
        commit: (write: QueueWrite) =>
          Effect.suspend(() =>
            Effect.flatMap(
              Effect.try({
                catch: (cause) => new StoreError({ cause }),
                try: () => withRecordedScopes(write, recorded),
              }),
              (prepared) => gated.commit(prepared)
            )
          ),
      });
    });
  }

  recorded(runId: string): Promise<StoredScope> {
    return this.#call(async () => {
      const [row] = await this.#database
        .select({ body: queueRuns.body })
        .from(queueRuns)
        .where(
          and(
            eq(queueRuns.scope, this.#scope),
            eq(queueRuns.id, runId as RunId)
          )
        );
      return readRecordedScope(row?.body.checkpoint);
    });
  }

  async #loadJobs(
    transaction: QueueTransaction,
    write: QueueWrite
  ): Promise<ReadonlyMap<string, Job>> {
    const jobs = new Map<string, Job>(
      (write.jobs ?? []).map((job) => [job.id, job])
    );
    const missing = new Set<string>();
    for (const event of write.events ?? []) {
      if ("run" in event && !jobs.has(event.run.jobId)) {
        missing.add(event.run.jobId);
      }
    }
    if (missing.size > 0) {
      const rows = await transaction
        .select({ body: queueJobs.body, id: queueJobs.id })
        .from(queueJobs)
        .where(
          and(
            eq(queueJobs.scope, this.#scope),
            inList(queueJobs.id, [...missing])
          )
        );
      for (const row of rows) {
        jobs.set(row.id, row.body);
      }
    }
    return jobs;
  }

  #workflowEvents(
    write: QueueWrite,
    jobs: ReadonlyMap<string, Job>
  ): readonly QueueEvent[] {
    const kept: QueueEvent[] = [];
    for (const event of write.events ?? []) {
      if (!("run" in event)) {
        kept.push(event);
        continue;
      }
      const job = jobs.get(event.run.jobId);
      if (job === undefined || !isTask(job)) {
        kept.push(event);
      }
    }
    return kept;
  }

  #call<T>(call: () => Promise<T>): Promise<T> {
    return this.#gate.run(() => asBusy(call));
  }
}
