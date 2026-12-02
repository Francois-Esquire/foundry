import type {
  HarnessActivity,
  HarnessActivityEvent,
} from "@foundry/core/agents";
import type { SessionMessage } from "../schema";
import { listActiveRoleMessages } from "../session/queries";
import { Sessions } from "../session/sessions";
import type { SessionStore } from "../store";
import { redactHarnessSummary } from "./permission";

export function reduceHarnessActivities(
  messages: readonly SessionMessage[]
): HarnessActivityEvent[] {
  const activities = new Map<string, HarnessActivityEvent>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "harness_activity") {
        continue;
      }
      const { event } = part;
      const key = JSON.stringify([event.sessionId, event.harness, event.id]);
      const previous = activities.get(key);
      if (!previous || event.revision > previous.revision) {
        activities.set(key, event);
      }
    }
  }
  return [...activities.values()];
}

export function isActivityActive(activity: HarnessActivityEvent): boolean {
  return activity.status === "running" || activity.status === "waiting";
}

const activityWrites = new WeakMap<SessionStore, Map<string, Promise<void>>>();

function preserveDurableActivity(
  previous: HarnessActivityEvent | undefined,
  sanitized: HarnessActivity,
  expectedRevision: number | undefined
): HarnessActivity {
  if (
    expectedRevision !== undefined ||
    previous?.lifetime !== "sandbox" ||
    sanitized.lifetime !== "session"
  ) {
    return sanitized;
  }
  return {
    ...sanitized,
    ...(sanitized.deadline === undefined && previous.deadline !== undefined
      ? { deadline: previous.deadline }
      : {}),
    lifetime: "sandbox",
    ...(previous.startedAt === undefined
      ? {}
      : { startedAt: previous.startedAt }),
    ...(isActivityActive(previous) && sanitized.status === "unknown"
      ? { status: previous.status }
      : {}),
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

export function createHarnessActivityRecorder(settings: {
  agentId: string;
  harness: string;
  sessionId: string;
  store: SessionStore;
  onActivity?: (event: HarnessActivityEvent) => void | Promise<void>;
}): (
  activity: HarnessActivity,
  options?: { readonly expectedRevision?: number }
) => Promise<HarnessActivityEvent | undefined> {
  let writes = activityWrites.get(settings.store);
  if (!writes) {
    writes = new Map();
    activityWrites.set(settings.store, writes);
  }
  const key = JSON.stringify([settings.sessionId, settings.harness]);
  const sharedWrites = writes;
  const observed = new Set<string>();
  const persistActivity = async (
    activity: HarnessActivity,
    options?: { readonly expectedRevision?: number }
  ): Promise<HarnessActivityEvent | undefined> => {
    const history = await listActiveRoleMessages(
      settings.store,
      settings.sessionId,
      "system"
    );
    const previous = reduceHarnessActivities(history).find(
      (candidate) =>
        candidate.harness === settings.harness && candidate.id === activity.id
    );
    if (skipExpectedRevision(previous, options?.expectedRevision)) {
      return;
    }
    if (previous && isLateProgress(previous, activity)) {
      return;
    }
    const safe = preserveDurableActivity(
      previous,
      sanitizeActivity(activity),
      options?.expectedRevision
    );
    if (previous && sameActivity(previous, safe)) {
      if (!observed.has(activity.id) && isActivityActive(previous)) {
        observed.add(activity.id);
        await settings.onActivity?.(previous);
        return previous;
      }
      return;
    }
    const event: HarnessActivityEvent = {
      ...safe,
      agentId: settings.agentId,
      harness: settings.harness,
      revision: (previous?.revision ?? 0) + 1,
      sessionId: settings.sessionId,
    };
    await new Sessions({ store: settings.store }).appendMessage({
      parts: [{ event, type: "harness_activity" }],
      role: "system",
      sessionId: settings.sessionId,
    });
    observed.add(activity.id);
    await settings.onActivity?.(event);
    return event;
  };
  return (activity, options) => {
    const pending = sharedWrites.get(key) ?? Promise.resolve();
    const write = pending.then(() => persistActivity(activity, options));
    const settled = write.then(
      () => undefined,
      () => undefined
    );
    sharedWrites.set(key, settled);
    settled.finally(() => {
      if (sharedWrites.get(key) === settled) {
        sharedWrites.delete(key);
      }
    });
    return write;
  };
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

function sanitizeActivity(activity: HarnessActivity): HarnessActivity {
  return {
    id: activity.id,
    kind: activity.kind,
    lifetime: activity.lifetime,
    status: activity.status,
    title: redactHarnessSummary(activity.title),
    ...(activity.nativeId === undefined ? {} : { nativeId: activity.nativeId }),
    ...(activity.parentId === undefined ? {} : { parentId: activity.parentId }),
    ...(activity.actions === undefined ? {} : { actions: activity.actions }),
    ...(activity.command === undefined
      ? {}
      : { command: redactHarnessSummary(activity.command) }),
    ...(activity.deadline === undefined ? {} : { deadline: activity.deadline }),
    ...(activity.endedAt === undefined ? {} : { endedAt: activity.endedAt }),
    ...(activity.prompt === undefined
      ? {}
      : { prompt: redactHarnessSummary(activity.prompt) }),
    ...(activity.schedule === undefined
      ? {}
      : { schedule: redactHarnessSummary(activity.schedule) }),
    ...(activity.startedAt === undefined
      ? {}
      : { startedAt: activity.startedAt }),
    ...(activity.stop === undefined
      ? {}
      : {
          stop: activity.stop.available
            ? { available: true }
            : {
                available: false,
                reason: redactHarnessSummary(activity.stop.reason),
              },
        }),
    ...(activity.summary === undefined
      ? {}
      : { summary: redactHarnessSummary(activity.summary) }),
  };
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
