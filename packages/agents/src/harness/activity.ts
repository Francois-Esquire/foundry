import {
  ACTIVITY_ENDED_STOP_REASON,
  ACTIVITY_UNKNOWN_STOP_REASON,
  deriveActivityActions,
  type HarnessActivity,
  type HarnessActivityEvent,
  type HarnessActivityObservationOptions,
  type HarnessActivityPopulationSnapshot,
  type HarnessActivityStop,
  isActivityActiveStatus,
  isActivityTerminalStatus,
  stopUnavailable,
} from "@foundry/core/agents";
import type { SessionMessage } from "../schema";
import { listActiveRoleMessages } from "../session/queries";
import { Sessions } from "../session/sessions";
import type { SessionStore } from "../store";
import { redactHarnessDetail, redactHarnessSummary } from "./permission";

export interface RecordHarnessActivityOptions
  extends HarnessActivityObservationOptions {
  readonly expectedRevision?: number;
}

export interface HarnessActivityRecorder {
  reconcileSnapshot(
    snapshot: HarnessActivityPopulationSnapshot
  ): Promise<readonly HarnessActivityEvent[]>;
  (
    activity: HarnessActivity,
    options?: RecordHarnessActivityOptions
  ): Promise<HarnessActivityEvent | undefined>;
}

interface ReducedActivityEntry {
  readonly event: HarnessActivityEvent;
  readonly executionOrder: string | undefined;
}

function higherOrder(
  current: string | undefined,
  candidate: string | undefined
): string | undefined {
  if (candidate === undefined) {
    return current;
  }
  if (current === undefined || candidate > current) {
    return candidate;
  }
  return current;
}

function reduceActivityEntries(
  messages: readonly SessionMessage[]
): Map<string, ReducedActivityEntry> {
  const activities = new Map<string, ReducedActivityEntry>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "harness_activity") {
        continue;
      }
      const { event, executionOrder } = part;
      const key = JSON.stringify([event.sessionId, event.harness, event.id]);
      const previous = activities.get(key);
      const nextOrder = higherOrder(previous?.executionOrder, executionOrder);
      if (!previous || event.revision > previous.event.revision) {
        activities.set(key, { event, executionOrder: nextOrder });
      } else if (nextOrder !== previous.executionOrder) {
        activities.set(key, { ...previous, executionOrder: nextOrder });
      }
    }
  }
  return activities;
}

export function reduceHarnessActivities(
  messages: readonly SessionMessage[]
): HarnessActivityEvent[] {
  return [...reduceActivityEntries(messages).values()].map(
    (entry) => entry.event
  );
}

export function isActivityActive(activity: HarnessActivityEvent): boolean {
  return isActivityActiveStatus(activity.status);
}

interface StoreActivityState {
  readonly executionOrders: Map<string, string>;
  readonly populations: Map<string, string>;
  readonly writes: Map<string, Promise<void>>;
}

const storeStates = new WeakMap<SessionStore, StoreActivityState>();

function stateForStore(store: SessionStore): StoreActivityState {
  let state = storeStates.get(store);
  if (!state) {
    state = {
      executionOrders: new Map(),
      populations: new Map(),
      writes: new Map(),
    };
    storeStates.set(store, state);
  }
  return state;
}

function preserveDurableActivity(
  previous: HarnessActivityEvent | undefined,
  sanitized: HarnessActivity,
  expectedRevision: number | undefined,
  newerExecution: boolean
): HarnessActivity {
  if (
    expectedRevision !== undefined ||
    previous?.lifetime !== "sandbox" ||
    sanitized.lifetime !== "session"
  ) {
    return sanitized;
  }
  const status =
    isActivityActive(previous) && sanitized.status === "unknown"
      ? previous.status
      : sanitized.status;
  return {
    ...sanitized,
    ...(sanitized.deadline === undefined && previous.deadline !== undefined
      ? { deadline: previous.deadline }
      : {}),
    lifetime: "sandbox",
    ...(!newerExecution && previous.startedAt !== undefined
      ? { startedAt: previous.startedAt }
      : {}),
    status,
  };
}

function skipExpectedRevision(
  previous: HarnessActivityEvent | undefined,
  expectedRevision: number | undefined
): boolean {
  return (
    expectedRevision !== undefined &&
    (previous === undefined ||
      previous.revision !== expectedRevision ||
      !isActivityActive(previous))
  );
}

function resolveUnknownStop(
  stop: HarnessActivityStop | undefined
): HarnessActivityStop {
  if (stop === undefined || stop.available) {
    return stopUnavailable(ACTIVITY_UNKNOWN_STOP_REASON);
  }
  return stopUnavailable(redactHarnessSummary(stop.reason));
}

function resolveControls(
  activity: HarnessActivity,
  previous: HarnessActivityEvent | undefined,
  newerExecution: boolean
): {
  readonly actions: HarnessActivity["actions"];
  readonly stop: HarnessActivityStop | undefined;
} {
  if (isActivityTerminalStatus(activity.status)) {
    const stop = stopUnavailable(ACTIVITY_ENDED_STOP_REASON);
    return {
      actions: deriveActivityActions(activity.status, stop),
      stop,
    };
  }
  if (isActivityActiveStatus(activity.status)) {
    if (activity.stop !== undefined) {
      const stop: HarnessActivityStop = activity.stop.available
        ? { available: true }
        : stopUnavailable(redactHarnessSummary(activity.stop.reason));
      return {
        actions: deriveActivityActions(activity.status, stop),
        stop,
      };
    }
    if (activity.actions !== undefined) {
      return {
        actions: activity.actions,
        stop: undefined,
      };
    }
    if (
      !newerExecution &&
      previous !== undefined &&
      isActivityActive(previous) &&
      previous.stop !== undefined
    ) {
      return {
        actions: deriveActivityActions(activity.status, previous.stop),
        stop: previous.stop,
      };
    }
    return { actions: undefined, stop: undefined };
  }
  const stop = resolveUnknownStop(activity.stop);
  return {
    actions: deriveActivityActions(activity.status, stop),
    stop,
  };
}

function resolveTimestamps(
  activity: HarnessActivity,
  previous: HarnessActivityEvent | undefined,
  newerExecution: boolean,
  clock: () => number
): {
  readonly endedAt: number | undefined;
  readonly startedAt: number | undefined;
} {
  const startedAt = newerExecution
    ? (activity.startedAt ??
      (isActivityActiveStatus(activity.status) ? clock() : undefined))
    : (activity.startedAt ?? previous?.startedAt);
  if (isActivityTerminalStatus(activity.status)) {
    return {
      endedAt: activity.endedAt ?? previous?.endedAt ?? clock(),
      startedAt,
    };
  }
  return {
    endedAt: undefined,
    startedAt,
  };
}

function sanitizeActivity(
  activity: HarnessActivity,
  previous: HarnessActivityEvent | undefined,
  newerExecution: boolean,
  clock: () => number
): HarnessActivity {
  const { actions, stop } = resolveControls(activity, previous, newerExecution);
  const { endedAt, startedAt } = resolveTimestamps(
    activity,
    previous,
    newerExecution,
    clock
  );
  return {
    id: activity.id,
    kind: activity.kind,
    lifetime: activity.lifetime,
    status: activity.status,
    title: redactHarnessSummary(activity.title),
    ...(activity.nativeId === undefined ? {} : { nativeId: activity.nativeId }),
    ...(activity.parentId === undefined ? {} : { parentId: activity.parentId }),
    ...(actions === undefined ? {} : { actions }),
    ...(activity.command === undefined
      ? {}
      : { command: redactHarnessDetail(activity.command) }),
    ...(activity.deadline === undefined ? {} : { deadline: activity.deadline }),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(activity.prompt === undefined
      ? {}
      : { prompt: redactHarnessDetail(activity.prompt) }),
    ...(activity.schedule === undefined
      ? {}
      : { schedule: redactHarnessSummary(activity.schedule) }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(stop === undefined ? {} : { stop }),
    ...(activity.summary === undefined
      ? {}
      : { summary: redactHarnessSummary(activity.summary) }),
  };
}

export function createHarnessActivityRecorder(settings: {
  agentId: string;
  clock?: () => number;
  harness: string;
  sessionId: string;
  store: SessionStore;
  onActivity?: (event: HarnessActivityEvent) => void | Promise<void>;
}): HarnessActivityRecorder {
  const clock = settings.clock ?? Date.now;
  const state = stateForStore(settings.store);
  const queueKey = JSON.stringify([settings.sessionId, settings.harness]);
  const observed = new Set<string>();
  const entryKey = (id: string) =>
    JSON.stringify([settings.sessionId, settings.harness, id]);

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const pending = state.writes.get(queueKey) ?? Promise.resolve();
    const write = pending.then(work);
    const settled = write.then(
      () => undefined,
      () => undefined
    );
    state.writes.set(queueKey, settled);
    settled.finally(() => {
      if (state.writes.get(queueKey) === settled) {
        state.writes.delete(queueKey);
      }
    });
    return write;
  };

  const appendEvent = async (
    safe: HarnessActivity,
    previous: HarnessActivityEvent | undefined,
    executionOrder: string | undefined
  ): Promise<HarnessActivityEvent> => {
    const event: HarnessActivityEvent = {
      ...safe,
      agentId: settings.agentId,
      harness: settings.harness,
      revision: (previous?.revision ?? 0) + 1,
      sessionId: settings.sessionId,
    };
    await new Sessions({ clock, store: settings.store }).appendMessage({
      parts: [
        {
          event,
          ...(executionOrder === undefined ? {} : { executionOrder }),
          type: "harness_activity",
        },
      ],
      role: "system",
      sessionId: settings.sessionId,
    });
    observed.add(event.id);
    await settings.onActivity?.(event);
    return event;
  };

  const persistActivity = async (
    activity: HarnessActivity,
    options?: RecordHarnessActivityOptions
  ): Promise<HarnessActivityEvent | undefined> => {
    const history = await listActiveRoleMessages(
      settings.store,
      settings.sessionId,
      "system"
    );
    const key = entryKey(activity.id);
    const stored = reduceActivityEntries(history).get(key);
    const previous = stored?.event;
    if (skipExpectedRevision(previous, options?.expectedRevision)) {
      return;
    }
    const previousOrder = higherOrder(
      state.executionOrders.get(key),
      stored?.executionOrder
    );
    const order = evaluateExecutionOrder(
      previous,
      previousOrder,
      options?.executionOrder
    );
    if (order === "stale") {
      return;
    }
    const newerExecution = order === "newer";
    if (previous && !newerExecution && isLateProgress(previous, activity)) {
      return;
    }
    const safe = preserveDurableActivity(
      previous,
      sanitizeActivity(activity, previous, newerExecution, clock),
      options?.expectedRevision,
      newerExecution
    );
    const nextOrder = higherOrder(previousOrder, options?.executionOrder);
    updateStoreTracking(state, key, safe, options, nextOrder);
    if (previous && sameActivity(previous, safe)) {
      if (!observed.has(activity.id) && isActivityActive(previous)) {
        observed.add(activity.id);
        await settings.onActivity?.(previous);
        return previous;
      }
      return;
    }
    return await appendEvent(safe, previous, nextOrder);
  };

  const reconcile = async (
    snapshot: HarnessActivityPopulationSnapshot
  ): Promise<readonly HarnessActivityEvent[]> => {
    const history = await listActiveRoleMessages(
      settings.store,
      settings.sessionId,
      "system"
    );
    const liveIds = new Set(snapshot.liveIds);
    const closed: HarnessActivityEvent[] = [];
    for (const [key, entry] of reduceActivityEntries(history)) {
      const previous = entry.event;
      if (
        previous.harness !== settings.harness ||
        !isActivityActive(previous) ||
        liveIds.has(previous.id)
      ) {
        continue;
      }
      if (state.populations.get(key) !== snapshot.population) {
        continue;
      }
      state.populations.delete(key);
      const {
        agentId: _agentId,
        harness: _harness,
        revision: _revision,
        sessionId: _sessionId,
        ...base
      } = previous;
      const safe = sanitizeActivity(
        {
          ...base,
          endedAt: clock(),
          status: "complete",
        },
        previous,
        false,
        clock
      );
      const nextOrder = higherOrder(
        state.executionOrders.get(key),
        entry.executionOrder
      );
      closed.push(await appendEvent(safe, previous, nextOrder));
    }
    return closed;
  };

  const recorder = ((
    activity: HarnessActivity,
    options?: RecordHarnessActivityOptions
  ) =>
    enqueue(() =>
      persistActivity(activity, options)
    )) as HarnessActivityRecorder;
  recorder.reconcileSnapshot = (snapshot) => enqueue(() => reconcile(snapshot));
  return recorder;
}

function evaluateExecutionOrder(
  previous: HarnessActivityEvent | undefined,
  previousOrder: string | undefined,
  incomingOrder: string | undefined
): "stale" | "newer" | "current" {
  if (incomingOrder === undefined) {
    return "current";
  }
  if (previousOrder === undefined) {
    return previous === undefined || isActivityActiveStatus(previous.status)
      ? "newer"
      : "current";
  }
  if (incomingOrder < previousOrder) {
    return "stale";
  }
  return incomingOrder > previousOrder ? "newer" : "current";
}

function updateStoreTracking(
  state: StoreActivityState,
  key: string,
  safe: HarnessActivity,
  options: RecordHarnessActivityOptions | undefined,
  nextOrder: string | undefined
): void {
  if (nextOrder !== undefined) {
    state.executionOrders.set(key, nextOrder);
  }
  if (isActivityTerminalStatus(safe.status)) {
    state.populations.delete(key);
    return;
  }
  if (options?.population !== undefined && safe.lifetime !== "sandbox") {
    state.populations.set(key, options.population);
  }
}

function isLateProgress(
  previous: HarnessActivityEvent,
  activity: HarnessActivity
): boolean {
  return (
    !isActivityActive(previous) &&
    previous.status !== "unknown" &&
    (activity.status === "running" ||
      activity.status === "waiting" ||
      activity.status === "unknown") &&
    activity.kind !== "watch" &&
    activity.kind !== "schedule"
  );
}

function sameActivity(
  previous: HarnessActivityEvent,
  safe: HarnessActivity
): boolean {
  const {
    agentId: _agentId,
    harness: _harness,
    sessionId: _sessionId,
    revision: _revision,
    ...snapshot
  } = previous;
  return (
    Object.entries(safe).every(
      ([key, value]) =>
        JSON.stringify(value) ===
        JSON.stringify(snapshot[key as keyof HarnessActivity])
    ) && Object.keys(snapshot).length === Object.keys(safe).length
  );
}
