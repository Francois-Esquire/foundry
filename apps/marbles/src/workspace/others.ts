import { basename } from "node:path";
import {
  deriveActivityActions,
  isActivityActiveStatus,
  stopUnavailable,
} from "@foundry/core/agents";
import { DatabaseActivityStore } from "~/database/activities";
import { asBusy } from "~/database/busy";
import type { StoreDatabase } from "~/database/open";
import { ResourceView } from "~/database/resources";
import type { ScheduleSnapshot } from "~/database/triggers";
import { storedSchedules } from "~/database/triggers";
import { WorkspaceRegistry } from "~/database/workspaces";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import {
  OTHER_WORKSPACE_STOP_REASON,
  type OwnerWorkspace,
  type RunSnapshot,
  type TriggerSnapshot,
} from "~/model/dashboard";
import { insideState } from "~/state/workspace";
import type { OtherWorkspaces } from "./snapshot";
import { storedRunSnapshot } from "./snapshot";

const RUNS = 100;
const REFRESH_MS = 2000;

export interface OtherWorkspacesOptions {
  readonly database: StoreDatabase;
  readonly state?: string;
  readonly workspace: string;
}

export function otherWorkspaces(
  options: OtherWorkspacesOptions
): (now: number) => Promise<OtherWorkspaces> {
  const { database, state, workspace } = options;
  const accepts =
    state === undefined ? () => true : (id: string) => insideState(state, id);
  const registry = new WorkspaceRegistry({
    acceptWorkspace: accepts,
    database,
  });
  const view = new ResourceView({ database });
  let last: { readonly at: number; readonly read: OtherWorkspaces } | undefined;

  async function read(now: number): Promise<OtherWorkspaces> {
    const owners = new Map(
      (await registry.list()).map((record): [string, OwnerWorkspace] => [
        record.id,
        { id: record.id, name: basename(record.root) },
      ])
    );
    const ownerOf = (id: string): OwnerWorkspace =>
      owners.get(id) ?? { id, name: id };
    const otherOwners = [...owners.values()].filter(
      (owner) => owner.id !== workspace
    );
    const otherRuns = (await view.runs(RUNS)).filter(
      ({ workspaceId }) => workspaceId !== workspace && accepts(workspaceId)
    );
    const runIdsByOwner = new Map<string, string[]>();
    for (const { workspaceId, value } of otherRuns) {
      const list = runIdsByOwner.get(workspaceId);
      if (list === undefined) {
        runIdsByOwner.set(workspaceId, [value.record.id]);
      } else {
        list.push(value.record.id);
      }
    }
    const [ownerActivityEntries, triggerGroups] = await Promise.all([
      Promise.all(
        [...runIdsByOwner.entries()].map(
          async ([ownerId, runIds]) =>
            [
              ownerId,
              await new DatabaseActivityStore({
                database,
                scope: ownerId,
              }).load({ runIds }),
            ] as const
        )
      ),
      Promise.all(
        otherOwners.map(async (owner) =>
          (await storedSchedules(database, owner.id, NODE_OWNER_LIVENESS)).map(
            (stored) => triggerSnapshot(stored, owner)
          )
        )
      ),
    ]);
    const ownerActivities = new Map(ownerActivityEntries);
    const runs = otherRuns.map(({ workspaceId, value }) =>
      ownedElsewhere(
        storedRunSnapshot(
          value.record,
          now,
          ownerActivities.get(workspaceId) ?? []
        ),
        ownerOf(workspaceId)
      )
    );
    const triggers: TriggerSnapshot[] = triggerGroups.flat();
    return { runs, triggers };
  }

  return async (now) => {
    if (last === undefined || now - last.at >= REFRESH_MS) {
      try {
        last = { at: now, read: await asBusy(() => read(now)) };
      } catch {
        last = { at: now, read: { runs: [], triggers: [] } };
      }
    }
    return last.read;
  };
}

function ownedElsewhere(run: RunSnapshot, owner: OwnerWorkspace): RunSnapshot {
  const activities = run.activities?.map((activity) => {
    if (!isActivityActiveStatus(activity.status)) {
      return activity;
    }
    const stop =
      activity.stop?.available === false
        ? activity.stop
        : stopUnavailable(OTHER_WORKSPACE_STOP_REASON);
    return {
      ...activity,
      actions: deriveActivityActions(activity.status, stop),
      stop,
    };
  });
  return {
    ...run,
    ...(activities === undefined ? {} : { activities }),
    name: `${run.name} · ${owner.name}`,
    workspace: owner,
  };
}

function triggerSnapshot(
  stored: ScheduleSnapshot,
  owner: OwnerWorkspace
): TriggerSnapshot {
  const { failure, key, kind, label, lastStatus, nextDue, pending, running } =
    stored;
  let status: TriggerSnapshot["status"] =
    kind === "monitor" ? "watching" : "waiting";
  if (lastStatus === "failed" || failure !== undefined) {
    status = "failed";
  }
  if (running !== null) {
    status = "running";
  }
  return {
    description: `${kind} in ${owner.name}${pending === undefined ? "" : ` · a launch of ${pending} waits`}`,
    ...(failure === undefined ? {} : { failure }),
    id: key,
    kind,
    name: `${label} · ${owner.name}`,
    ...(nextDue === undefined
      ? {}
      : { next: new Date(nextDue).toLocaleString() }),
    status,
    targetId: pending ?? key,
    workspace: owner,
  };
}
