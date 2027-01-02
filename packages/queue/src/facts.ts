import type { QueueEvent } from "./domain";
export function factOf(event: QueueEvent) {
  const base = {
    at: new Date(event.at).toISOString(),
    id: event.id,
  };
  if ("job" in event) {
    return { ...base, jobId: event.job.id, type: event.type };
  }
  if ("run" in event) {
    return {
      ...base,
      jobId: event.run.jobId,
      revision: event.run.revision,
      runId: event.run.id,
      type: event.type,
    };
  }
  return {
    ...base,
    revision: event.suspension.revision,
    runId: event.suspension.runId,
    suspensionId: event.suspension.id,
    type: event.type,
  };
}
