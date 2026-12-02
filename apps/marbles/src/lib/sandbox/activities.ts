import type {
  HarnessActivityEvent,
  HarnessSession,
} from "@foundry/agents/harness";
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

const stopSchema = z.discriminatedUnion("available", [
  z.object({ available: z.literal(true) }),
  z.object({ available: z.literal(false), reason: z.string() }),
]);

export const activityRecordSchema = z.object({
  event: z.object({
    actions: z.array(z.literal("stop")).optional(),
    agentId: z.string(),
    command: z.string().optional(),
    deadline: z.number().int().nonnegative().optional(),
    endedAt: z.number().int().nonnegative().optional(),
    harness: z.string(),
    id: z.string(),
    kind: z.enum(["subagent", "task", "watch", "schedule"]),
    lifetime: z.enum(["session", "sandbox"]),
    nativeId: z.string().optional(),
    parentId: z.string().optional(),
    prompt: z.string().optional(),
    revision: z.number().int().nonnegative(),
    schedule: z.string().optional(),
    sessionId: z.string(),
    startedAt: z.number().int().nonnegative().optional(),
    status: z.enum([
      "running",
      "waiting",
      "complete",
      "failed",
      "cancelled",
      "unknown",
    ]),
    stop: stopSchema.optional(),
    summary: z.string().optional(),
    title: z.string(),
  }),
  source: sourceSchema,
});

export interface ActivityRecord {
  readonly event: HarnessActivityEvent;
  readonly source: ActivitySource;
}

export interface ActivityStore {
  load(): Promise<readonly ActivityRecord[]>;
  put(key: string, record: ActivityRecord): Promise<void>;
}

const OPEN_STATUSES: ReadonlySet<string> = new Set(["running", "waiting"]);
const CLOSED_OUT = "its process exited while it was running";
const UNREPORTED_AFTER_RESTART = "not reported by the harness on the next turn";
const NO_LIVE_SESSION_STOP_REASON =
  "No live harness session is attached to stop this activity.";
const ENDED_STOP_REASON = "Activity has already ended.";

export class HarnessActivities {
  readonly #records = new Map<string, ActivityRecord>();
  readonly #sessions = new Map<string, HarnessSession>();
  readonly #observed = new Map<string, Set<string>>();
  readonly #store: ActivityStore | undefined;
  readonly #feed: FeedPublisher | undefined;

  constructor(options: { store?: ActivityStore; feed?: FeedPublisher } = {}) {
    this.#store = options.store;
    this.#feed = options.feed;
  }

  async load(): Promise<void> {
    for (const record of (await this.#store?.load()) ?? []) {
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
      generate: async (input, options) => {
        const message = await session.generate(input, options);
        if (message.status === "complete") {
          await this.reconcile(sessionId);
        }
        return message;
      },
      stream: (input, options) => {
        const turn = session.stream(input, options);
        const message = turn.message.then(async (settled) => {
          if (settled.status === "complete") {
            await this.reconcile(sessionId);
          }
          return settled;
        });
        return {
          message,
          outcome: turn.outcome,
          output: turn.output,
          partialOutputStream: turn.partialOutputStream,
          result: turn.result,
          [Symbol.asyncIterator]: () => turn[Symbol.asyncIterator](),
          text: turn.text,
          usage: turn.usage,
        };
      },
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

  async reconcile(sessionId: string): Promise<number> {
    let closed = 0;
    for (const [key, record] of this.#records) {
      const { event, source } = record;
      if (
        event.sessionId !== sessionId ||
        event.lifetime !== "sandbox" ||
        !OPEN_STATUSES.has(event.status) ||
        this.#observed.get(sessionId)?.has(event.id)
      ) {
        continue;
      }
      const next: ActivityRecord = {
        event: {
          ...event,
          actions: [],
          endedAt: Date.now(),
          revision: event.revision + 1,
          status: "failed",
          stop: { available: false, reason: ENDED_STOP_REASON },
          summary: UNREPORTED_AFTER_RESTART,
        },
        source,
      };
      await this.#store?.put(key, next);
      this.#records.set(key, next);
      closed += 1;
    }
    return closed;
  }

  async closeOut(ended: (runId: string) => boolean): Promise<number> {
    let closed = 0;
    for (const [key, record] of this.#records) {
      const { event, source } = record;
      if (
        event.lifetime === "sandbox" ||
        !OPEN_STATUSES.has(event.status) ||
        this.#observed.get(event.sessionId)?.has(event.id) ||
        !ended(source.runId)
      ) {
        continue;
      }
      const next: ActivityRecord = {
        event: {
          ...event,
          actions: [],
          endedAt: Date.now(),
          revision: event.revision + 1,
          status: "failed",
          stop: { available: false, reason: ENDED_STOP_REASON },
          summary: CLOSED_OUT,
        },
        source,
      };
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
        !OPEN_STATUSES.has(record.event.status)
      ) {
        return record;
      }
      const stop =
        record.event.stop?.available === false
          ? record.event.stop
          : ({
              available: false,
              reason: NO_LIVE_SESSION_STOP_REASON,
            } as const);
      return {
        ...record,
        event: {
          ...record.event,
          actions: [],
          ...(record.event.lifetime === "sandbox"
            ? {}
            : { status: "unknown" as const }),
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
    if (
      !(
        activity?.stop?.available !== false &&
        activity?.actions?.includes("stop") &&
        OPEN_STATUSES.has(activity.status) &&
        session?.stopActivity
      )
    ) {
      throw new Error(
        "This activity cannot be stopped through its current harness connection."
      );
    }
    await session.stopActivity(activityId);
  }

  #key({ event, source }: ActivityRecord): string {
    return sha256HexSync(
      JSON.stringify([source.runId, source.path, event.sessionId, event.id])
    );
  }
}
