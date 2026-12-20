import type { Run, RunId } from "@foundry/queue";
import {
  queueJobs,
  queueRunEntries,
  queueRuns,
} from "@foundry/queue/store/tables";
import { and, asc, eq } from "drizzle-orm";
import { asBusy } from "~/database/busy";
import { marblesExecutionGaps } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import { RecordsGate } from "~/lib/events/records-gate";
import type { ExecutionRun, RetentionGap } from "~/lib/executions/record";
import { annexOf, executionOf } from "~/lib/executions/record";
import type { ExecutionStore, Removal } from "~/lib/executions/store";
import { storedRetentionGap, withRemovals } from "~/lib/executions/store";

export interface DatabaseExecutionStoreOptions {
  readonly database: StoreDatabase;
  readonly scope: string;
}

type Queries = Pick<StoreDatabase, "delete" | "insert" | "select" | "update">;

export class DatabaseExecutionStore implements ExecutionStore {
  readonly #database: StoreDatabase;
  readonly #scope: string;
  readonly #gate = new RecordsGate("the execution store is closed");

  constructor(options: DatabaseExecutionStoreOptions) {
    this.#database = options.database;
    this.#scope = options.scope;
  }

  close(): Promise<void> {
    return this.#gate.close();
  }

  gaps(): Promise<readonly RetentionGap[]> {
    return this.#call(() => gapsIn(this.#database, this.#scope));
  }

  remove(
    _ids: readonly string[],
    removals: readonly Removal[],
    updatedAt: string
  ): Promise<readonly RetentionGap[]> {
    return this.#call(() =>
      this.#database.transaction(async (transaction) => {
        const known = new Map(
          (await gapsIn(transaction, this.#scope)).map((gap) => [
            gap.scope,
            gap,
          ])
        );
        const gaps = withRemovals(known, removals, updatedAt);
        for (const scope of new Set(removals.map((each) => each.scope))) {
          const gap = gaps.get(scope);
          if (gap === undefined) {
            continue;
          }
          const kept = storedRetentionGap(gap);
          const fields = {
            removed: kept.removed,
            through: kept.through,
            updatedAt: kept.updatedAt,
          };
          await transaction
            .insert(marblesExecutionGaps)
            .values({ ...fields, gapScope: kept.scope, scope: this.#scope })
            .onConflictDoUpdate({
              set: fields,
              target: [
                marblesExecutionGaps.scope,
                marblesExecutionGaps.gapScope,
              ],
            });
        }
        return [...gaps.values()];
      })
    );
  }

  #call<T>(call: () => Promise<T>): Promise<T> {
    return this.#gate.run(() => asBusy(call));
  }
}

async function gapsIn(
  database: Queries,
  scope: string
): Promise<readonly RetentionGap[]> {
  const rows = await database
    .select()
    .from(marblesExecutionGaps)
    .where(eq(marblesExecutionGaps.scope, scope));
  return rows.map((row) => ({
    removed: row.removed,
    scope: row.gapScope,
    through: row.through,
    updatedAt: row.updatedAt,
  }));
}

export const matchingRunJob = and(
  eq(queueJobs.scope, queueRuns.scope),
  eq(queueJobs.id, queueRuns.jobId)
);

export async function readExecution(
  database: Queries,
  id: string,
  workspaceId?: string
): Promise<ExecutionRun | null> {
  const [row] = await database
    .select({
      job: queueJobs.body,
      run: queueRuns.body,
      scope: queueRuns.scope,
    })
    .from(queueRuns)
    .innerJoin(queueJobs, matchingRunJob)
    .where(
      and(
        eq(queueRuns.id, id as Run["id"]),
        workspaceId === undefined ? undefined : eq(queueRuns.scope, workspaceId)
      )
    );
  if (row === undefined) {
    return null;
  }
  const entries = await database
    .select({
      body: queueRunEntries.body,
      entryId: queueRunEntries.entryId,
      position: queueRunEntries.position,
      runId: queueRunEntries.runId,
    })
    .from(queueRunEntries)
    .where(
      and(
        eq(queueRunEntries.scope, row.scope),
        eq(queueRunEntries.runId, id as RunId)
      )
    )
    .orderBy(asc(queueRunEntries.position), asc(queueRunEntries.entryId));
  return executionOf(row.job, row.run, annexOf(entries));
}
