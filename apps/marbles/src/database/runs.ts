import type { Job, QueueEvent, RunId } from "@foundry/queue";
import type { QueueStoreService, QueueWrite } from "@foundry/queue/store";
import type { QueueTransaction } from "@foundry/queue/store/sqlite";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { queueJobs, queueRuns } from "@foundry/queue/store/tables";
import { and, eq, ne } from "drizzle-orm";
import { Effect } from "effect";
import { z } from "zod";
import { asBusy } from "~/database/busy";
import { ChangeRecorder } from "~/database/changes";
import { removeAnnexes } from "~/database/executions";
import { inList } from "~/database/lists";
import {
  DuplicateResourceIdError,
  recordResourceChanges,
  trackedResourceIds,
  withCommitEffects,
} from "~/database/resource-changes";
import { marblesWorkflowRuns } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import { RecordsGate } from "~/lib/events/records-gate";
import { RUNS, sourceKey } from "~/lib/events/source";
import { isTask } from "~/lib/executions/record";
import { runEventsOf } from "~/lib/runs/records";
import type { RecordedScope } from "~/lib/runs/scope";
import {
  filedRuns,
  gatedQueueStore,
  ownedQueueWrite,
  type RunStore,
  type StoredScope,
} from "~/lib/runs/store";

const RUNS_KEY = sourceKey(RUNS) ?? "runs";

export interface DatabaseRunStoreOptions {
  readonly changes?: ChangeRecorder;
  readonly database: StoreDatabase;
  readonly scope: string;
}

const recordedRow = z.object({
  ledger: z.record(z.string(), z.unknown()),
  literals: z.record(z.string(), z.record(z.string(), z.unknown())),
  sessionId: z.string().nullable(),
});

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
    const store = makeSqliteQueueStore({
      database: withCommitEffects(this.#database),
      onCommit: async (transaction, write) => {
        const deleted = write.deleteRuns ?? [];
        const jobs = await this.#loadJobs(transaction, write);
        const runIds: string[] = [];
        const taskRunIds: RunId[] = [];
        for (const run of write.runs ?? []) {
          const job = jobs.get(run.jobId);
          if (job === undefined || !isTask(job)) {
            runIds.push(run.id);
          } else {
            taskRunIds.push(run.id);
          }
        }
        if (taskRunIds.length > 0) {
          const [collision] = await transaction
            .select({ id: queueRuns.id, scope: queueRuns.scope })
            .from(queueRuns)
            .where(
              and(
                inList(queueRuns.id, taskRunIds),
                ne(queueRuns.scope, this.#scope)
              )
            )
            .limit(1);
          if (collision !== undefined) {
            throw new DuplicateResourceIdError(
              "run",
              collision.id,
              collision.scope
            );
          }
        }
        const trackedDeleted = await trackedResourceIds(
          transaction,
          "run",
          deleted
        );
        await recordResourceChanges(transaction, [
          ...runIds.map((id) => ({
            id,
            kind: "run" as const,
            removed: false,
            workspaceId: this.#scope,
          })),
          ...[...trackedDeleted].map((id) => ({
            id,
            kind: "run" as const,
            removed: true,
            workspaceId: this.#scope,
          })),
        ]);
        await this.#file(transaction, write, recorded);
        await this.#changes.record(
          transaction,
          RUNS_KEY,
          runEventsOf(this.#workflowEvents(write, jobs))
        );
        await removeAnnexes(transaction, this.#scope, deleted);
      },
      scope: this.#scope,
    });
    return this.#call(() => {
      const gated = gatedQueueStore(store, (call) => this.#call(call));
      return Promise.resolve({
        ...gated,
        commit: (write: QueueWrite) =>
          Effect.suspend(() => gated.commit(ownedQueueWrite(write))),
      });
    });
  }

  recorded(runId: string): Promise<StoredScope> {
    return this.#call(async () => {
      const [row] = await this.#database
        .select({
          ledger: marblesWorkflowRuns.ledger,
          literals: marblesWorkflowRuns.literals,
          sessionId: marblesWorkflowRuns.sessionId,
        })
        .from(marblesWorkflowRuns)
        .where(
          and(
            eq(marblesWorkflowRuns.scope, this.#scope),
            eq(marblesWorkflowRuns.runId, runId)
          )
        );
      if (row === undefined) {
        return { ledger: {} };
      }
      const { ledger, literals, sessionId } = recordedRow.parse(row);
      return sessionId === null
        ? { ledger }
        : { ledger, literals, session: sessionId };
    });
  }

  async #file(
    transaction: QueueTransaction,
    write: QueueWrite,
    recorded: (runId: string) => RecordedScope | undefined
  ): Promise<void> {
    for (const { runId, scope } of filedRuns(write, recorded)) {
      const recording = {
        ledger: { ...scope.ledger },
        literals: { ...scope.literals },
        sessionId: scope.session.id,
      };
      await transaction
        .insert(marblesWorkflowRuns)
        .values({ ...recording, runId, scope: this.#scope })
        .onConflictDoUpdate({
          set: recording,
          target: [marblesWorkflowRuns.scope, marblesWorkflowRuns.runId],
        });
    }
    const deleted = write.deleteRuns ?? [];
    if (deleted.length > 0) {
      await transaction
        .delete(marblesWorkflowRuns)
        .where(
          and(
            eq(marblesWorkflowRuns.scope, this.#scope),
            inList(marblesWorkflowRuns.runId, deleted)
          )
        );
    }
  }

  async #loadJobs(
    transaction: QueueTransaction,
    write: QueueWrite
  ): Promise<ReadonlyMap<string, Job>> {
    const jobs = new Map<string, Job>(
      (write.jobs ?? []).map((job) => [job.id, job])
    );
    const missing = new Set<string>();
    for (const run of write.runs ?? []) {
      if (!jobs.has(run.jobId)) {
        missing.add(run.jobId);
      }
    }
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
