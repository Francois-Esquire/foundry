import type { SessionStore } from "@foundry/agents/store";
import {
  canStopHarnessActivity,
  isActivityActiveStatus,
} from "@foundry/core/agents";
import type { FeedEntrySnapshot } from "~/lib/feed/read";
import type { RunRecord } from "~/lib/runs/records";
import type { ReadonlyRunScopes } from "~/lib/runs/scope";
import type { LiveWork } from "~/lib/runs/step-work";
import type { ActivityRecord } from "~/lib/sandbox/activities";
import type { LiveRun } from "~/model/dashboard";

const MAX_DELEGATION_DEPTH = 8;

export function liveRuns(
  records: readonly RunRecord[],
  scopes: ReadonlyRunScopes
): readonly LiveRun[] {
  return records.flatMap((record) => {
    const scope = scopes.get(record.id);
    return scope === undefined ? [] : [{ record, work: scope.work() }];
  });
}

export function liveActivities(
  activities: readonly ActivityRecord[],
  runs: readonly LiveRun[]
): readonly ActivityRecord[] {
  if (runs.length === 0) {
    return [];
  }
  const liveRunIds = new Set(runs.map((run) => run.record.id));
  return activities.filter((activity) => liveRunIds.has(activity.source.runId));
}

export interface LiveView {
  readonly records: readonly RunRecord[];
  readonly work: ReadonlyMap<string, readonly LiveWork[]>;
}

export function liveView(
  records: readonly RunRecord[],
  scopes: ReadonlyRunScopes,
  elsewhere: readonly LiveRun[] = []
): LiveView {
  const work = new Map(
    [...scopes].map((scope) => [scope.id, scope.work()] as const)
  );
  const owned = new Map<string, RunRecord>();
  for (const run of elsewhere) {
    if (!work.has(run.record.id)) {
      owned.set(run.record.id, run.record);
      work.set(run.record.id, run.work);
    }
  }
  const listed = new Set(records.map((record) => record.id));
  return {
    records: [
      ...records.map((record) => owned.get(record.id) ?? record),
      ...[...owned.values()].filter((record) => !listed.has(record.id)),
    ],
    work,
  };
}

function activityRecordKey({ event, source }: ActivityRecord): string {
  return JSON.stringify([source.runId, source.path, event.sessionId, event.id]);
}

function activityRank(record: ActivityRecord): number {
  const { event } = record;
  if (canStopHarnessActivity(event)) {
    return 3;
  }
  if (isActivityActiveStatus(event.status)) {
    return 2;
  }
  if (event.status !== "unknown") {
    return 1;
  }
  return 0;
}

export function mergeActivities(
  own: readonly ActivityRecord[],
  elsewhere: readonly ActivityRecord[]
): readonly ActivityRecord[] {
  const merged = new Map<string, ActivityRecord>();
  for (const record of own) {
    merged.set(activityRecordKey(record), record);
  }
  for (const record of elsewhere) {
    const key = activityRecordKey(record);
    const kept = merged.get(key);
    if (
      kept === undefined ||
      record.event.revision > kept.event.revision ||
      (record.event.revision === kept.event.revision &&
        activityRank(record) > activityRank(kept))
    ) {
      merged.set(key, record);
    }
  }
  return [...merged.values()];
}

async function delegatingTurn(
  sessions: Pick<SessionStore, "getSession">,
  asking: string,
  running: ReadonlySet<string>
): Promise<string | undefined> {
  let session = asking;
  for (let depth = 0; depth < MAX_DELEGATION_DEPTH; depth += 1) {
    const parent = (await sessions.getSession(session).catch(() => null))
      ?.parentSessionId;
    if (!parent) {
      return;
    }
    if (running.has(parent)) {
      return parent;
    }
    session = parent;
  }
}

export async function questionOwners(
  sessions: Pick<SessionStore, "getSession">,
  feed: readonly FeedEntrySnapshot[],
  live: ReadonlyMap<string, readonly LiveWork[]>
): Promise<ReadonlyMap<string, string>> {
  const running = new Set(
    [...live.values()]
      .flat()
      .flatMap((work) => (work.kind === "agent" ? [work.sessionId] : []))
  );
  const asking = new Set(
    feed.flatMap((entry) =>
      entry.kind === "input" &&
      entry.input?.status === "open" &&
      entry.input.sessionId !== undefined &&
      live.has(entry.run) &&
      !running.has(entry.input.sessionId)
        ? [entry.input.sessionId]
        : []
    )
  );
  const owners = new Map<string, string>();
  for (const session of asking) {
    const owner = await delegatingTurn(sessions, session, running);
    if (owner !== undefined) {
      owners.set(session, owner);
    }
  }
  return owners;
}
