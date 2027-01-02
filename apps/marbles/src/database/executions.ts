import type { Run, RunId } from "@foundry/queue";
import {
  queueJobs,
  queueRunEntries,
  queueRuns,
} from "@foundry/queue/store/tables";
import { and, asc, eq } from "drizzle-orm";
import type { StoreDatabase } from "~/database/types";
import type { ExecutionRun } from "~/lib/executions/record";
import { annexOf, executionOf } from "~/lib/executions/record";

type Queries = Pick<StoreDatabase, "delete" | "insert" | "select" | "update">;

export const matchingRunJob = and(
  eq(queueJobs.scope, queueRuns.scope),
  eq(queueJobs.id, queueRuns.jobId)
);

export async function readExecution(
  database: Queries,
  id: string,
  workspaceId?: string
): Promise<ExecutionRun | null> {
  const [row, duplicate] = await database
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
    )
    .limit(2);
  if (duplicate) {
    throw new Error(`Multiple runs have ID "${id}". Specify a workspace.`);
  }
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
