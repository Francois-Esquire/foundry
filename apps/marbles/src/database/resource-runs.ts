import type { ProcessIdentity } from "@foundry/lib/process-identity";
import type { Job, Run } from "@foundry/queue";
import { queueJobs, queueRuns } from "@foundry/queue/store/tables";
import { and, eq } from "drizzle-orm";
import { matchingRunJob } from "~/database/executions";
import type { StoreDatabase } from "~/database/types";
import { executionOf, isTask } from "~/lib/executions/record";
import { isRunId, type RunRecord, runRecordOf } from "~/lib/runs/records";
import {
  completedRunOutput,
  matchesRun,
  type RunFilter,
  runIdentity,
  summarizeRun,
} from "~/lib/runs/resource";

export interface RunResource extends ReturnType<typeof summarizeRun> {
  readonly output?: unknown;
  readonly owner: ProcessIdentity | null;
  readonly record: RunRecord;
  readonly text?: string;
}

function project(job: Job, run: Run): RunResource {
  const record = runRecordOf(job, run);
  const execution = executionOf(job, run);
  const { queuedAt, settledAt, startedAt } = execution.timestamps;
  const identity = runIdentity(
    record.step,
    record.input,
    execution.correlation
  );
  const summary = summarizeRun(
    {
      endedAt: settledAt,
      error: record.error?.message,
      id: record.id,
      queuedAt,
      startedAt,
      status: execution.status,
    },
    identity
  );
  return {
    ...summary,
    ...(record.status === "complete"
      ? completedRunOutput(identity.kind, record.output)
      : {}),
    owner: execution.owner ?? null,
    record,
  };
}

export async function runRecords(
  database: StoreDatabase,
  scope: string,
  id: string | undefined,
  query: RunFilter
): Promise<readonly RunResource[]> {
  if (id !== undefined && !isRunId(id)) {
    return [];
  }
  const rows = await database
    .select({ job: queueJobs.body, run: queueRuns.body })
    .from(queueRuns)
    .innerJoin(queueJobs, matchingRunJob)
    .where(
      and(
        eq(queueRuns.scope, scope),
        id === undefined ? undefined : eq(queueRuns.id, id)
      )
    );
  return rows
    .filter(({ job }) => !isTask(job))
    .map(({ job, run }) => project(job, run))
    .filter((resource) => matchesRun(resource, query));
}
