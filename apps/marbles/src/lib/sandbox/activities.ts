import {
  createHarnessActivityRecorder,
  type HarnessActivityEvent,
  type HarnessSession,
  harnessActivityEventSchema,
  reduceHarnessActivities,
} from "@foundry/agents/harness";
import type { SessionStore } from "@foundry/agents/store";
import {
  ACTIVITY_ENDED_STOP_REASON,
  canStopHarnessActivity,
  deriveActivityActions,
  isActivityActiveStatus,
  stopUnavailable,
} from "@foundry/core/agents";
import { z } from "zod";
import type { FeedPublisher } from "~/lib/feed";
import { sha256HexSync } from "~/lib/shared/hash";
import { wrapSession } from "./wrapped-session";

const sourceSchema = z.object({
  definition: z.string(),
  path: z.array(z.string()),
  runId: z.string(),
});
export type ActivitySource = z.infer<typeof sourceSchema>;

export const activityRecordSchema = z.object({
  event: harnessActivityEventSchema,
  source: sourceSchema,
});

export interface ActivityRecord {
  readonly event: HarnessActivityEvent;
  readonly source: ActivitySource;
}

export interface ActivityLoadQuery {
  readonly includeActive?: boolean;
  readonly runIds?: readonly string[];
}

export interface ActivityStore {
  load(query?: ActivityLoadQuery): Promise<readonly ActivityRecord[]>;
  put(key: string, record: ActivityRecord): Promise<void>;
}

const CLOSED_OUT = "its process exited while it was running";
const NO_LIVE_SESSION_STOP_REASON =
  "No live harness session is attached to stop this activity.";
const UNCONFIRMED_AFTER_RESTART_STOP_REASON =
  "Activity state has not been confirmed since restart.";

export class HarnessActivities {
  readonly #records = new Map<string, ActivityRecord>();
  readonly #sessions = new Map<string, HarnessSession>();
  readonly #observed = new Map<string, Set<string>>();
  readonly #loadedRunIds = new Set<string>();
  #loadedActive = false;
  #loadedAll: boolean;
  readonly #store: ActivityStore | undefined;
  readonly #sessionStore: SessionStore | undefined;
  readonly #feed: FeedPublisher | undefined;

  constructor(
    options: {
      feed?: FeedPublisher;
      sessions?: SessionStore;
      store?: ActivityStore;
    } = {}
  ) {
    this.#loadedAll = false;
    this.#store = options.store;
    this.#sessionStore = options.sessions;
    this.#feed = options.feed;
  }

  async load(
    query?: ActivityLoadQuery,
    options: { readonly cache?: boolean; readonly refresh?: boolean } = {}
  ): Promise<void> {
    if (this.#store === undefined) {
      return;
    }
    if (query === undefined) {
      const records = await this.#store.load();
      this.#loadedAll = true;
      this.#loadedActive = true;
      this.#mergeLoaded(records);
      return;
    }
    const refresh = options.refresh === true;
    const cache = options.cache !== false;
    if (this.#loadedAll && !refresh) {
      return;
    }
    const includeActive =
      query.includeActive === true && (refresh || !this.#loadedActive);
    const runIds = [...new Set(query.runIds ?? [])].filter(
      (runId) => refresh || !this.#loadedRunIds.has(runId)
    );
    if (!includeActive && runIds.length === 0) {
      return;
    }
    const records = await this.#store.load({
      ...(includeActive ? { includeActive: true } : {}),
      ...(runIds.length > 0 ? { runIds } : {}),
    });
    if (includeActive && cache) {
      this.#loadedActive = true;
    }
    if (cache) {
      for (const runId of runIds) {
        this.#loadedRunIds.add(runId);
      }
    }
    this.#mergeLoaded(records);
  }

  #mergeLoaded(records: readonly ActivityRecord[]): void {
    for (const record of records) {
      const key = this.#key(record);
      const kept = this.#records.get(key);
      if (kept === undefined || kept.event.revision < record.event.revision) {
        this.#records.set(key, record);
      }
    }
  }

  attach(
    sessionId: string,
    session: HarnessSession,
    { delegated = false }: { readonly delegated?: boolean } = {}
  ): HarnessSession {
    const stopActivity = session.stopActivity?.bind(session);
    const tracked = wrapSession(session, {
      close: async () => {
        try {
          await session.close?.();
        } finally {
          if (this.#sessions.get(sessionId) === tracked) {
            this.#sessions.delete(sessionId);
            this.#observed.delete(sessionId);
          }
        }
      },
      ...(delegated
        ? {
            stopActivity: (id: string) => {
              if (id === sessionId) {
                return session.interrupt();
              }
              if (stopActivity) {
                return stopActivity(id);
              }
              return Promise.reject(
                new Error("This activity cannot be stopped.")
              );
            },
          }
        : {}),
    });
    this.#sessions.set(sessionId, tracked);
    this.#observed.set(sessionId, new Set(delegated ? [sessionId] : []));
    return tracked;
  }

  async record(
    event: HarnessActivityEvent,
    source: ActivitySource
  ): Promise<void> {
    const record = { event, source };
    const key = this.#key(record);
    const kept = this.#records.get(key);
    if (kept !== undefined && kept.event.revision > event.revision) {
      return;
    }
    if (kept !== undefined && kept.event.revision === event.revision) {
      this.#observed.get(event.sessionId)?.add(event.id);
      return;
    }
    await this.#store?.put(key, record);
    const current = this.#records.get(key);
    if (current !== undefined && current.event.revision >= event.revision) {
      return;
    }
    const previous = current;
    this.#records.set(key, record);
    this.#observed.get(event.sessionId)?.add(event.id);
    if (
      previous?.event.status !== event.status &&
      ["complete", "failed"].includes(event.status)
    ) {
      await this.#feed?.publish(
        {
          body: event.summary ?? `${event.kind} ${event.status}.`,
          key: `harness-activity:${key}`,
          kind: "milestone",
          media: [],
          title: `${event.title}: ${event.status}`,
        },
        source
      );
    }
  }

  async closeOut(ended: (runId: string) => boolean): Promise<number> {
    let closed = 0;
    for (const [key, record] of this.#records) {
      const { event, source } = record;
      if (
        event.lifetime === "sandbox" ||
        !isActivityActiveStatus(event.status) ||
        this.#observed.get(event.sessionId)?.has(event.id) ||
        !ended(source.runId)
      ) {
        continue;
      }
      const nextEvent = await this.#closeOutEvent(event);
      if (nextEvent === undefined) {
        continue;
      }
      const next: ActivityRecord = { event: nextEvent, source };
      await this.#store?.put(key, next);
      this.#records.set(key, next);
      closed += 1;
    }
    return closed;
  }

  list(): readonly ActivityRecord[] {
    return [...this.#records.values()].map((record) => {
      if (
        this.#observed.get(record.event.sessionId)?.has(record.event.id) ||
        !isActivityActiveStatus(record.event.status)
      ) {
        return record;
      }
      if (record.event.lifetime === "sandbox") {
        const stop = stopUnavailable(UNCONFIRMED_AFTER_RESTART_STOP_REASON);
        return {
          ...record,
          event: {
            ...record.event,
            actions: deriveActivityActions(record.event.status, stop),
            stop,
          },
        };
      }
      const stop =
        record.event.stop?.available === false
          ? record.event.stop
          : stopUnavailable(NO_LIVE_SESSION_STOP_REASON);
      return {
        ...record,
        event: {
          ...record.event,
          actions: deriveActivityActions("unknown", stop),
          status: "unknown" as const,
          stop,
        },
      };
    });
  }

  async stop(sessionId: string, activityId: string): Promise<void> {
    const session = this.#sessions.get(sessionId);
    const activity = this.list().find(
      (record) =>
        record.event.sessionId === sessionId && record.event.id === activityId
    )?.event;
    if (!(canStopHarnessActivity(activity) && session?.stopActivity)) {
      throw new Error(
        "This activity cannot be stopped through its current harness connection."
      );
    }
    await session.stopActivity(activityId);
  }

  async #closeOutEvent(
    event: HarnessActivityEvent
  ): Promise<HarnessActivityEvent | undefined> {
    if (
      this.#sessionStore !== undefined &&
      (await this.#sessionStore.getSession(event.sessionId)) !== null
    ) {
      const recordActivity = createHarnessActivityRecorder({
        agentId: event.agentId,
        harness: event.harness,
        sessionId: event.sessionId,
        store: this.#sessionStore,
      });
      const recorded = await recordActivity(
        {
          ...event,
          endedAt: Date.now(),
          status: "failed",
          summary: CLOSED_OUT,
        },
        { expectedRevision: event.revision }
      );
      if (recorded !== undefined) {
        return recorded;
      }
      const messages = await this.#sessionStore.listMessages(event.sessionId);
      const latest = reduceHarnessActivities(messages).find(
        (candidate) =>
          candidate.harness === event.harness && candidate.id === event.id
      );
      if (latest !== undefined) {
        return latest.revision > event.revision ? latest : undefined;
      }
    }
    const stop = stopUnavailable(ACTIVITY_ENDED_STOP_REASON);
    return {
      ...event,
      actions: deriveActivityActions("failed", stop),
      endedAt: Date.now(),
      revision: event.revision + 1,
      status: "failed",
      stop,
      summary: CLOSED_OUT,
    };
  }

  #key({ event, source }: ActivityRecord): string {
    return sha256HexSync(
      JSON.stringify([source.runId, source.path, event.sessionId, event.id])
    );
  }
}
