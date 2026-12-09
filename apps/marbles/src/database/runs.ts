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
} from "~/database/resource-changes";
import { marblesWorkflowRuns } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import { RecordsGate } from "~/lib/events/records-gate";
import { RUNS, sourceKey } from "~/lib/events/source";
import { isTask } from "~/lib/executions/record";
import { runEventsOf } from "~/lib/runs/records";
import type { RecordedScope } from "~/lib/runs/scope";
import type { RunStore, StoredScope } from "~/lib/runs/store";
import { filedRuns, gatedQueueStore, ownedQueueWrite } from "~/lib/runs/store";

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
      database: this.#database,
      onCommit: async (transaction, write) => {
        const deleted = write.deleteRuns ?? [];
        const jobs = new Map<string, Job | undefined>(
          (write.jobs ?? []).map((job) => [job.id, job])
        );
        const runIds: string[] = [];
        const taskRunIds: RunId[] = [];
        for (const run of write.runs ?? []) {
          const job = await this.#jobOf(transaction, jobs, run.jobId);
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
          runEventsOf(await this.#workflowEvents(transaction, write, jobs))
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

  async #jobOf(
    transaction: QueueTransaction,
    jobs: Map<string, Job | undefined>,
    jobId: Job["id"]
  ): Promise<Job | undefined> {
    if (!jobs.has(jobId)) {
      const [row] = await transaction
        .select({ body: queueJobs.body })
        .from(queueJobs)
        .where(and(eq(queueJobs.scope, this.#scope), eq(queueJobs.id, jobId)));
      jobs.set(jobId, row?.body);
    }
    return jobs.get(jobId);
  }

  async #workflowEvents(
    transaction: QueueTransaction,
    write: QueueWrite,
    jobs: Map<string, Job | undefined>
  ): Promise<readonly QueueEvent[]> {
    const kept: QueueEvent[] = [];
    for (const event of write.events ?? []) {
      if (!("run" in event)) {
        kept.push(event);
        continue;
      }
      const job = await this.#jobOf(transaction, jobs, event.run.jobId);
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
