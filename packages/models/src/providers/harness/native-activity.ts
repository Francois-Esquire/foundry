import {
  ACTIVITY_ENDED_STOP_REASON,
  canStopHarnessActivity,
  classifyActivityExecutionOrder,
  deriveActivityActions,
  type HarnessActivity,
  type HarnessActivityObservationOptions,
  type HarnessActivityStop,
  isActivityActiveStatus,
  isActivityTerminalStatus,
  isLateActivityUpdate,
  resolveActivityControls,
  resolveActivityTimestamps,
  stopUnavailable,
} from "@foundry/core/agents";
import type { DriverRun } from "./tool-report";

export type ActivityStatus = HarnessActivity["status"];
export type NativeActivityUpdate = Omit<Partial<HarnessActivity>, "actions">;

const DEFAULT_CLOSED_REASON = "Harness connection is closed.";

interface CloseState {
  readonly closed: boolean;
  readonly closeReason: string;
  readonly preserveDurableOnClose: boolean;
}

function normalizeActivityState(
  merged: HarnessActivity,
  update: NativeActivityUpdate,
  previous: HarnessActivity | undefined,
  newerExecution: boolean,
  clock: () => number,
  closeState: CloseState
): {
  readonly actions: HarnessActivity["actions"];
  readonly endedAt: number | undefined;
  readonly startedAt: number | undefined;
  readonly status: ActivityStatus;
  readonly stop: HarnessActivityStop | undefined;
} {
  const status: ActivityStatus =
    closeState.closed &&
    isActivityActiveStatus(merged.status) &&
    !(closeState.preserveDurableOnClose && merged.lifetime === "sandbox")
      ? "unknown"
      : merged.status;
  const { endedAt, startedAt } = resolveActivityTimestamps(
    { endedAt: update.endedAt, startedAt: update.startedAt, status },
    previous,
    newerExecution,
    clock,
    { defaultStartedAt: true }
  );
  if (closeState.closed) {
    const stop = stopUnavailable(closeState.closeReason);
    return {
      actions: deriveActivityActions(status, stop),
      endedAt,
      startedAt,
      status,
      stop,
    };
  }
  const { actions, stop } = resolveActivityControls(
    { actions: undefined, status, stop: update.stop },
    previous,
    newerExecution
  );
  return { actions, endedAt, startedAt, status, stop };
}

function shouldPublishOnClose(
  activity: HarnessActivity,
  keepDurable: boolean
): boolean {
  const active = isActivityActiveStatus(activity.status);
  const stoppable = canStopHarnessActivity(activity);
  if (keepDurable) {
    return stoppable || (active && activity.stop === undefined);
  }
  return active || stoppable;
}

function buildActivity(
  id: string,
  nativeKey: string,
  previous: HarnessActivity | undefined,
  update: NativeActivityUpdate,
  newerExecution: boolean,
  clock: () => number,
  closeState: CloseState
): HarnessActivity {
  const merged: HarnessActivity = {
    id,
    kind: "task",
    lifetime: "session",
    nativeId: nativeKey,
    status: "unknown",
    title: "Native task",
    ...previous,
    ...update,
  };
  const { actions, endedAt, startedAt, status, stop } = normalizeActivityState(
    merged,
    update,
    previous,
    newerExecution,
    clock,
    closeState
  );
  const { endedAt: _droppedEndedAt, ...rest } = merged;
  return {
    ...rest,
    ...(actions === undefined ? {} : { actions }),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(startedAt === undefined ? {} : { startedAt }),
    status,
    ...(stop === undefined ? {} : { stop }),
  };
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
  const executionOrders = new Map<string, string>();
  const locallyStarted = new Set<string>();
  const populations = new Map<string, string>();
  const id = (nativeKey: string) => JSON.stringify([scope, nativeKey]);

  const updateTracking = (
    nativeKey: string,
    activity: HarnessActivity,
    options: HarnessActivityObservationOptions | undefined,
    previousOrder: string | undefined
  ): void => {
    const incomingOrder = options?.executionOrder;
    if (
      incomingOrder !== undefined &&
      (previousOrder === undefined || incomingOrder >= previousOrder)
    ) {
      executionOrders.set(nativeKey, incomingOrder);
    }
    if (
      isActivityTerminalStatus(activity.status) ||
      activity.lifetime === "sandbox"
    ) {
      populations.delete(nativeKey);
      return;
    }
    if (options?.population !== undefined) {
      populations.set(nativeKey, options.population);
    }
  };

  const publish = async (
    nativeKey: string,
    update: NativeActivityUpdate,
    options?: HarnessActivityObservationOptions,
    internal?: { readonly allowUnknownOrderReopen?: boolean }
  ) => {
    const previous = activities.get(nativeKey);
    const previousOrder = executionOrders.get(nativeKey);
    let order = classifyActivityExecutionOrder(
      previous,
      previousOrder,
      options?.executionOrder
    );
    if (order === "stale") {
      return;
    }
    const nextStatus = update.status ?? previous?.status ?? "unknown";
    const nextKind = update.kind ?? previous?.kind ?? "task";
    if (
      order === "current" &&
      previous !== undefined &&
      isActivityTerminalStatus(previous.status) &&
      previousOrder === undefined &&
      options?.executionOrder !== undefined &&
      isActivityActiveStatus(nextStatus) &&
      (!locallyStarted.has(nativeKey) ||
        internal?.allowUnknownOrderReopen === true)
    ) {
      order = "newer";
    }
    const newerExecution = order === "newer";
    if (
      previous !== undefined &&
      !newerExecution &&
      isLateActivityUpdate(previous, nextStatus, nextKind)
    ) {
      return;
    }
    const activity = buildActivity(
      id(nativeKey),
      nativeKey,
      previous,
      update,
      newerExecution,
      clock,
      { closed, closeReason, preserveDurableOnClose }
    );
    if (isActivityActiveStatus(activity.status)) {
      locallyStarted.add(nativeKey);
    }
    updateTracking(nativeKey, activity, options, previousOrder);
    activities.set(nativeKey, activity);
    await run.onActivity(activity, options);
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
          keepDurable || !isActivityActiveStatus(activity.status)
            ? activity.status
            : "unknown";
        await publish(nativeKey, {
          status,
          stop: stopUnavailable(reason),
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
    async snapshot(
      population: string,
      liveNativeKeys: ReadonlySet<string>
    ): Promise<void> {
      await run.onActivitySnapshot?.({
        liveIds: [...liveNativeKeys].map(id),
        population,
      });
      const now = clock();
      const stop = stopUnavailable(ACTIVITY_ENDED_STOP_REASON);
      for (const [nativeKey, activity] of activities) {
        if (
          populations.get(nativeKey) !== population ||
          activity.lifetime === "sandbox" ||
          isActivityTerminalStatus(activity.status) ||
          liveNativeKeys.has(nativeKey)
        ) {
          continue;
        }
        populations.delete(nativeKey);
        activities.set(nativeKey, {
          ...activity,
          actions: deriveActivityActions("complete", stop),
          endedAt: now,
          status: "complete",
          stop,
        });
      }
    },
    taskId(activityId: string) {
      if (closed) {
        return;
      }
      for (const activity of activities.values()) {
        if (activity.id === activityId && canStopHarnessActivity(activity)) {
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
