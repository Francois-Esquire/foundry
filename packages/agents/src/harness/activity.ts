import {
  classifyActivityExecutionOrder,
  type HarnessActivity,
  type HarnessActivityEvent,
  type HarnessActivityObservationOptions,
  type HarnessActivityPopulationSnapshot,
  isActivityActiveStatus,
  isActivityTerminalStatus,
  isLateActivityUpdate,
  resolveActivityControls,
  resolveActivityTimestamps,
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
  readonly population: string | undefined;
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
      const { event, executionOrder, population } = part;
      const key = JSON.stringify([event.sessionId, event.harness, event.id]);
      const previous = activities.get(key);
      const nextOrder = higherOrder(previous?.executionOrder, executionOrder);
      if (!previous || event.revision > previous.event.revision) {
        activities.set(key, { event, executionOrder: nextOrder, population });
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
  const keepActive =
    isActivityActive(previous) && sanitized.status === "unknown";
  const status = keepActive ? previous.status : sanitized.status;
  const keepStop = keepActive && previous.stop?.available === false;
  return {
    ...sanitized,
    ...(keepStop
      ? {
          ...(previous.actions === undefined
            ? {}
            : { actions: previous.actions }),
          stop: previous.stop,
        }
      : {}),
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

function sanitizeActivity(
  activity: HarnessActivity,
  previous: HarnessActivityEvent | undefined,
  newerExecution: boolean,
  clock: () => number
): HarnessActivity {
  const { actions, stop } = resolveActivityControls(
    activity,
    previous,
    newerExecution,
    redactHarnessSummary
  );
  const { endedAt, startedAt } = resolveActivityTimestamps(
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
    executionOrder: string | undefined,
    population: string | undefined,
    onPersisted?: () => void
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
          ...(population === undefined ? {} : { population }),
          type: "harness_activity",
        },
      ],
      role: "system",
      sessionId: settings.sessionId,
    });
    onPersisted?.();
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
    const order = classifyActivityExecutionOrder(
      previous,
      previousOrder,
      options?.executionOrder,
      { reopen: options?.reopen }
    );
    if (order === "stale") {
      return;
    }
    const newerExecution = order === "newer";
    if (
      previous &&
      !newerExecution &&
      isLateActivityUpdate(previous, activity.status, activity.kind)
    ) {
      return;
    }
    const safe = preserveDurableActivity(
      previous,
      sanitizeActivity(activity, previous, newerExecution, clock),
      options?.expectedRevision,
      newerExecution
    );
    const nextOrder = higherOrder(previousOrder, options?.executionOrder);
    const currentPopulation = state.populations.get(key) ?? stored?.population;
    const nextPopulation = resolveNextPopulation(
      safe,
      options,
      newerExecution,
      currentPopulation
    );
    const orderAdvanced = nextOrder !== stored?.executionOrder;
    const populationChanged = nextPopulation !== stored?.population;
    if (
      previous &&
      !orderAdvanced &&
      !populationChanged &&
      sameActivity(previous, safe)
    ) {
      updateStoreTracking(state, key, nextOrder, nextPopulation);
      if (!observed.has(activity.id) && isActivityActive(previous)) {
        observed.add(activity.id);
        await settings.onActivity?.(previous);
        return previous;
      }
      return;
    }
    return await appendEvent(safe, previous, nextOrder, nextPopulation, () => {
      updateStoreTracking(state, key, nextOrder, nextPopulation);
    });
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
        previous.lifetime === "sandbox" ||
        isActivityTerminalStatus(previous.status) ||
        liveIds.has(previous.id)
      ) {
        continue;
      }
      const population = state.populations.get(key) ?? entry.population;
      if (population !== snapshot.population) {
        continue;
      }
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
      closed.push(
        await appendEvent(safe, previous, nextOrder, undefined, () => {
          state.populations.delete(key);
        })
      );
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

function resolveNextPopulation(
  safe: HarnessActivity,
  options: RecordHarnessActivityOptions | undefined,
  newerExecution: boolean,
  currentPopulation: string | undefined
): string | undefined {
  if (isActivityTerminalStatus(safe.status) || safe.lifetime === "sandbox") {
    return undefined;
  }
  if (options?.population !== undefined) {
    return options.population;
  }
  if (newerExecution) {
    return undefined;
  }
  return currentPopulation;
}

function updateStoreTracking(
  state: StoreActivityState,
  key: string,
  nextOrder: string | undefined,
  nextPopulation: string | undefined
): void {
  if (nextOrder !== undefined) {
    state.executionOrders.set(key, nextOrder);
  }
  if (nextPopulation === undefined) {
    state.populations.delete(key);
  } else {
    state.populations.set(key, nextPopulation);
  }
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
