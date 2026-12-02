import type {
  HarnessActivity,
  HarnessActivityStop,
} from "@foundry/core/agents";
import type { DriverRun } from "./tool-report";

export type ActivityStatus = HarnessActivity["status"];

const ENDED_STOP_REASON = "Activity has already ended.";
const DEFAULT_CLOSED_REASON = "Harness connection is closed.";
const UNKNOWN_STOP_REASON = "Activity state is unknown.";

interface NormalizedControls {
  readonly actions: HarnessActivity["actions"];
  readonly endedAt: number | undefined;
  readonly startedAt: number | undefined;
  readonly status: ActivityStatus;
  readonly stop: HarnessActivityStop | undefined;
}

interface CloseState {
  readonly closed: boolean;
  readonly closeReason: string;
  readonly preserveDurableOnClose: boolean;
}

function normalizeActiveControls(
  update: Partial<HarnessActivity>,
  previous: HarnessActivity | undefined,
  merged: HarnessActivity
): Pick<NormalizedControls, "actions" | "stop"> {
  if (update.stop !== undefined) {
    const { stop } = update;
    return { actions: stop.available ? ["stop"] : [], stop };
  }
  if (update.actions !== undefined) {
    const { actions } = update;
    return {
      actions,
      stop: actions.includes("stop") ? { available: true } : previous?.stop,
    };
  }
  return { actions: merged.actions, stop: merged.stop };
}

function normalizeActivityState(
  merged: HarnessActivity,
  update: Partial<HarnessActivity>,
  previous: HarnessActivity | undefined,
  clock: () => number,
  closeState: CloseState
): NormalizedControls {
  let { actions, endedAt, startedAt, status, stop } = merged;
  if (isActiveStatus(status) && startedAt === undefined) {
    startedAt = clock();
  }
  if (isTerminalStatus(status)) {
    endedAt = update.endedAt ?? previous?.endedAt ?? clock();
    actions = [];
    stop = { available: false, reason: ENDED_STOP_REASON };
  } else if (isActiveStatus(status)) {
    endedAt = undefined;
    ({ actions, stop } = normalizeActiveControls(update, previous, merged));
  } else {
    actions = [];
    stop = update.stop ?? { available: false, reason: UNKNOWN_STOP_REASON };
  }
  if (closeState.closed) {
    actions = [];
    stop = { available: false, reason: closeState.closeReason };
    if (
      isActiveStatus(status) &&
      !(closeState.preserveDurableOnClose && merged.lifetime === "sandbox")
    ) {
      status = "unknown";
    }
  }
  return { actions, endedAt, startedAt, status, stop };
}

function shouldPublishOnClose(
  activity: HarnessActivity,
  keepDurable: boolean
): boolean {
  const active = isActiveStatus(activity.status);
  const hasStopControl =
    Boolean(activity.actions?.length) || Boolean(activity.stop?.available);
  if (keepDurable) {
    return hasStopControl || (active && activity.stop === undefined);
  }
  return active || hasStopControl;
}

export function createNativeActivities(
  initialRun: DriverRun,
  scope: string,
  clock: () => number = Date.now
) {
  let run = initialRun;
  let closed = false;
  let closeReason = DEFAULT_CLOSED_REASON;
  let preserveDurableOnClose = false;
  const activities = new Map<string, HarnessActivity>();
  const id = (nativeKey: string) => JSON.stringify([scope, nativeKey]);

  const publish = async (
    nativeKey: string,
    update: Partial<HarnessActivity>
  ) => {
    const previous = activities.get(nativeKey);
    const merged: HarnessActivity = {
      id: id(nativeKey),
      kind: "task",
      lifetime: "session",
      nativeId: nativeKey,
      status: "unknown",
      title: "Native task",
      ...previous,
      ...update,
    };
    const { actions, endedAt, startedAt, status, stop } =
      normalizeActivityState(merged, update, previous, clock, {
        closed,
        closeReason,
        preserveDurableOnClose,
      });
    const { endedAt: _droppedEndedAt, ...rest } = merged;
    const activity: HarnessActivity = {
      ...rest,
      ...(actions === undefined ? {} : { actions }),
      ...(endedAt === undefined ? {} : { endedAt }),
      ...(startedAt === undefined ? {} : { startedAt }),
      status,
      ...(stop === undefined ? {} : { stop }),
    };
    activities.set(nativeKey, activity);
    await run.onActivity(activity);
  };

  return {
    async close(
      reason = DEFAULT_CLOSED_REASON,
      options: { readonly preserveDurable?: boolean } = {}
    ) {
      closed = true;
      closeReason = reason;
      preserveDurableOnClose = options.preserveDurable ?? false;
      for (const [nativeKey, activity] of activities) {
        const keepDurable =
          preserveDurableOnClose && activity.lifetime === "sandbox";
        if (!shouldPublishOnClose(activity, keepDurable)) {
          continue;
        }
        const status =
          keepDurable || !isActiveStatus(activity.status)
            ? activity.status
            : "unknown";
        await publish(nativeKey, {
          actions: [],
          status,
          stop: { available: false, reason },
        });
      }
    },
    entries: () => activities.entries(),
    get: (nativeKey: string) => activities.get(nativeKey),
    has: (nativeKey: string) => activities.has(nativeKey),
    id,
    now: clock,
    publish,
    setRun(value: DriverRun) {
      run = value;
      closed = false;
      preserveDurableOnClose = false;
    },
    taskId(activityId: string) {
      if (closed) {
        return;
      }
      for (const activity of activities.values()) {
        if (
          activity.id === activityId &&
          isActiveStatus(activity.status) &&
          activity.actions?.includes("stop") &&
          activity.stop?.available !== false
        ) {
          return activity.nativeId;
        }
      }
    },
  };
}

export function activityStatus(
  value: unknown,
  statuses: Record<string, ActivityStatus>
): ActivityStatus {
  return typeof value === "string" && Object.hasOwn(statuses, value)
    ? (statuses[value] ?? "unknown")
    : "unknown";
}

export function isActiveStatus(status: ActivityStatus): boolean {
  return status === "running" || status === "waiting";
}

export function isTerminalStatus(status: ActivityStatus): boolean {
  return status === "complete" || status === "failed" || status === "cancelled";
}

export function stopUnavailable(reason: string): HarnessActivityStop {
  return { available: false, reason };
}
