import type { Page } from "@foundry/core/pagination";
import {
  EVENTS,
  type EventSource,
  eventChannel,
} from "@foundry/events/binding";
import { generateId } from "@foundry/lib/id";
import { pageAfter } from "@foundry/lib/pagination";
import { cloneMetadataPatch, mergeMetadata } from "@foundry/lib/patch";
import { type Clock, systemClock } from "@foundry/lib/time";
import {
  MessageNotFoundError,
  SessionNotFoundError,
  SessionRevisionError,
} from "../errors";
import type {
  MessageMetadata,
  MessageStatus,
  SessionChangeEvent,
  SessionMessage,
  SessionPart,
  SessionRecord,
  SessionRole,
  SessionStatus,
} from "../schema";
import type { MessagePageQuery, SessionStore } from "../store";
import { MemorySessionStore } from "../store/memory";
import { metadataFault, partsFault } from "../store/message-shape";
import { listActiveMessages, listFoldHistory } from "./queries";
import { keptValue } from "./serialize";

export interface CreateSessionInput {
  id?: string;
  parentMessageId?: string;
  parentSessionId?: string;
  recursionDepth?: number;
  title?: string;
}

export interface UpdateSessionInput {
  status?: SessionStatus;
  title?: string | null;
}

export interface CreateMessageInput {
  metadata?: MessageMetadata;
  parts: SessionPart[];
  role: SessionRole;
  sessionId: string;
  status?: MessageStatus;
  summarized?: boolean;
}

export type MessageMetadataPatch = {
  readonly [K in keyof MessageMetadata]?: MessageMetadata[K] | null;
};

export interface UpdateMessageInput {
  metadata?: MessageMetadataPatch | null;
  parts?: SessionPart[];
  status?: MessageStatus;
  summarized?: boolean;
}

export interface SummarizeInput {
  messageId: string;
  sessionId: string;
  summary: {
    parts: SessionPart[];
    metadata?: MessageMetadata;
    status?: MessageStatus;
  };
}

export interface SummarizeResult {
  summarizedIds: string[];
  summary: SessionMessage;
}

export interface SessionsOptions {
  readonly clock?: Clock;
  readonly id?: () => string;
  readonly store?: SessionStore;
}

const MAX_APPEND_RETRIES = 16;

export class Sessions {
  readonly #clock: Clock;
  readonly #id: () => string;
  readonly #store: SessionStore;
  #tail: Promise<unknown> = Promise.resolve();

  get [EVENTS](): EventSource<
    import("../schema").SessionChangeEvent
  >[typeof EVENTS] {
    return { channel: eventChannel(this.#store) };
  }
  constructor(options: SessionsOptions = {}) {
    this.#clock = options.clock ?? systemClock;
    this.#id = options.id ?? generateId;
    this.#store = options.store ?? new MemorySessionStore();
  }

  getSession(id: string): Promise<SessionRecord | null> {
    return this.#store.getSession(id);
  }

  getMessage(id: string): Promise<SessionMessage | null> {
    return this.#store.getMessage(id);
  }

  listMessages(sessionId: string): Promise<SessionMessage[]> {
    return this.#store.listMessages(sessionId);
  }

  async listMessagesPage(
    sessionId: string,
    query: MessagePageQuery = {}
  ): Promise<Page<SessionMessage, string>> {
    if (this.#store.listMessagesPage !== undefined) {
      return this.#store.listMessagesPage(sessionId, query);
    }
    const messages = (await this.#store.listMessages(sessionId)).filter(
      (message) => {
        if (query.role !== undefined && message.role !== query.role) {
          return false;
        }
        if (
          query.summarized !== undefined &&
          Boolean(message.summarized) !== query.summarized
        ) {
          return false;
        }
        return true;
      }
    );
    return pageAfter(messages, query, (message) => message.id);
  }

  async activeMessages(sessionId: string): Promise<SessionMessage[]> {
    return activeView(await listActiveMessages(this.#store, sessionId));
  }

  createSession(input: CreateSessionInput = {}): Promise<SessionRecord> {
    const record = keptSession(
      newSessionRecord(input, this.#clock(), this.#id)
    );
    const created = changeEvent(
      "session.created",
      record.id,
      record.createdAt,
      this.#id()
    );
    return this.#mutation(async (store) => {
      const existing = await store.getSession(record.id);
      if (existing) {
        return existing;
      }
      try {
        await store.commit({
          events: [created],
          expectedRevision: { [record.id]: null },
          putSessions: [record],
        });
        return record;
      } catch (error) {
        if (error instanceof SessionRevisionError) {
          const raced = await store.getSession(record.id);
          if (raced) {
            return raced;
          }
        }
        throw error;
      }
    });
  }

  updateSession(id: string, patch: UpdateSessionInput): Promise<SessionRecord> {
    const taken: UpdateSessionInput = {
      ...(patch.status === undefined ? {} : { status: patch.status }),
      ...(patch.title === undefined ? {} : { title: patch.title }),
    };
    const eventId = this.#id();
    return this.#mutation(async (store) => {
      const current = await store.getSession(id);
      if (!current) {
        throw new SessionNotFoundError(id);
      }
      const expected = current.revision ?? 0;
      const next = keptSession({
        ...patchSessionRecord(current, taken, this.#clock()),
        revision: expected + 1,
      });
      const changed =
        next.title !== current.title || next.status !== current.status;
      await store.commit({
        ...(changed
          ? {
              events: [
                changeEvent("session.updated", id, next.updatedAt, eventId),
              ],
            }
          : {}),
        expectedRevision: { [id]: expected },
        putSessions: [next],
      });
      return next;
    });
  }

  appendMessage(input: CreateMessageInput): Promise<SessionMessage> {
    let message: SessionMessage;
    try {
      message = keptMessage(newSessionMessage(input, this.#clock(), this.#id));
    } catch (error) {
      return Promise.reject(error);
    }
    const appended = messagesAppended(message, this.#id());
    return this.#serialized(async () => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await this.#transaction(async (store) => {
            const session = await store.getSession(message.sessionId);
            if (!session) {
              throw new SessionNotFoundError(message.sessionId);
            }
            const expected = session.revision ?? 0;
            await store.commit({
              events: [appended],
              expectedRevision: { [session.id]: expected },
              putMessages: [message],
              putSessions: [touched(session, message)],
            });
            return message;
          });
        } catch (error) {
          if (
            error instanceof SessionRevisionError &&
            attempt < MAX_APPEND_RETRIES
          ) {
            continue;
          }
          throw error;
        }
      }
    });
  }

  appendMessageIf(
    input: CreateMessageInput,
    admits: (history: readonly SessionMessage[]) => boolean
  ): Promise<SessionMessage | null> {
    let message: SessionMessage;
    try {
      message = keptMessage(newSessionMessage(input, this.#clock(), this.#id));
    } catch (error) {
      return Promise.reject(error);
    }
    const appended = messagesAppended(message, this.#id());
    return this.#mutation(async (store) => {
      const session = await store.getSession(message.sessionId);
      if (!session) {
        throw new SessionNotFoundError(message.sessionId);
      }
      if (!admits(await listActiveMessages(store, message.sessionId))) {
        return null;
      }
      const expected = session.revision ?? 0;
      await store.commit({
        events: [appended],
        expectedRevision: { [session.id]: expected },
        putMessages: [message],
        putSessions: [touched(session, message)],
      });
      return message;
    });
  }

  updateMessage(
    id: string,
    patch: UpdateMessageInput
  ): Promise<SessionMessage> {
    let taken: UpdateMessageInput;
    try {
      taken = keptPatch(id, patch);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#mutation(async (store) => {
      const initial = await store.getMessage(id);
      if (!initial) {
        throw new MessageNotFoundError(id);
      }
      const session = await store.getSession(initial.sessionId);
      if (!session) {
        throw new SessionNotFoundError(initial.sessionId);
      }
      const current =
        store.transaction === undefined ? await store.getMessage(id) : initial;
      if (!current) {
        throw new MessageNotFoundError(id);
      }
      const next = keptMessage(
        patchSessionMessage(current, taken, this.#clock()),
        {
          metadata: taken.metadata !== undefined && taken.metadata !== null,
          parts: taken.parts !== undefined,
        }
      );
      const expected = session.revision ?? 0;
      await store.commit({
        expectedRevision: { [session.id]: expected },
        putMessages: [next],
        putSessions: [keptSession({ ...session, revision: expected + 1 })],
      });
      return next;
    });
  }

  summarize(
    input: SummarizeInput,
    verifyFold?: (fold: readonly SessionMessage[]) => boolean
  ): Promise<SummarizeResult | null> {
    const { messageId, sessionId } = input;
    let summary: SessionMessage;
    try {
      summary = keptMessage(
        newSessionMessage(
          {
            metadata: input.summary.metadata,
            parts: input.summary.parts,
            role: "summary",
            sessionId,
            status: input.summary.status,
            summarized: false,
          },
          this.#clock(),
          this.#id
        )
      );
    } catch (error) {
      return Promise.reject(error);
    }
    const appended = messagesAppended(summary, this.#id());
    return this.#mutation(async (store) => {
      const session = await store.getSession(sessionId);
      if (!session) {
        return null;
      }
      const messages = await listFoldHistory(store, sessionId, messageId);
      const fold = foldSet(messages, messageId);
      if (
        fold.length === 0 ||
        (verifyFold !== undefined && !verifyFold(fold))
      ) {
        return null;
      }
      const now = this.#clock();
      const folded = fold.map((m) =>
        keptMessage(patchSessionMessage(m, { summarized: true }, now), {
          metadata: false,
          parts: false,
        })
      );
      const expected = session.revision ?? 0;
      await store.commit({
        events: [appended],
        expectedRevision: { [session.id]: expected },
        putMessages: [...folded, summary],
        putSessions: [touched(session, summary)],
      });
      return { summarizedIds: fold.map((m) => m.id), summary };
    });
  }

  #mutation<T>(work: (store: SessionStore) => Promise<T>): Promise<T> {
    return this.#serialized(() => this.#transaction(work));
  }

  #transaction<T>(work: (store: SessionStore) => Promise<T>): Promise<T> {
    const store = this.#store;
    return store.transaction === undefined
      ? work(store)
      : store.transaction(work);
  }

  #serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(work, work);
    this.#tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}

function changeEvent(
  type: "session.created" | "session.updated",
  sessionId: string,
  at: number,
  id: string = generateId()
): SessionChangeEvent {
  return { at: new Date(at).toISOString(), id, sessionId, type };
}

function messagesAppended(
  message: SessionMessage,
  id: string = generateId()
): SessionChangeEvent {
  return {
    at: new Date(message.createdAt).toISOString(),
    id,
    messageIds: [message.id],
    sessionId: message.sessionId,
    type: "session.messages.appended",
  };
}

function touched(
  session: SessionRecord,
  message: SessionMessage
): SessionRecord {
  return keptSession({
    ...session,
    revision: (session.revision ?? 0) + 1,
    updatedAt: Math.max(session.updatedAt, message.createdAt),
  });
}

function keptSession(record: SessionRecord): SessionRecord {
  return withoutUndefined(record);
}

function keptMessage(
  message: SessionMessage,
  supplied: { readonly metadata: boolean; readonly parts: boolean } = {
    metadata: true,
    parts: true,
  }
): SessionMessage {
  const { metadata, parts, ...fields } = withoutUndefined(message);
  const refuse = (why: string, cause?: unknown) =>
    new TypeError(`[sessions] cannot keep message ${message.id}: ${why}`, {
      cause,
    });
  let kept: Record<string, unknown>;
  try {
    kept = {
      ...fields,
      ...(metadata === undefined
        ? {}
        : { metadata: keptValue(metadata, "metadata") }),
      parts: keptValue(parts, "parts"),
    };
  } catch (cause) {
    throw refuse(cause instanceof Error ? cause.message : String(cause), cause);
  }
  const fault =
    (supplied.parts ? partsFault(kept.parts) : undefined) ??
    (supplied.metadata ? metadataFault(kept.metadata) : undefined);
  if (fault !== undefined) {
    throw refuse(`${fault.path} ${fault.reason}`);
  }
  return kept as unknown as SessionMessage;
}

function keptPatch(id: string, patch: UpdateMessageInput): UpdateMessageInput {
  let kept: UpdateMessageInput;
  try {
    kept = {
      ...(patch.metadata === undefined
        ? {}
        : {
            metadata:
              patch.metadata === null
                ? null
                : cloneMetadataPatch(patch.metadata, { label: "metadata" }),
          }),
      ...(patch.parts === undefined
        ? {}
        : { parts: keptValue(patch.parts, "parts") as SessionPart[] }),
      ...(patch.status === undefined ? {} : { status: patch.status }),
      ...(patch.summarized === undefined
        ? {}
        : { summarized: patch.summarized }),
    };
  } catch (cause) {
    throw new TypeError(
      `[sessions] cannot keep message ${id}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    );
  }
  const fault = patch.parts === undefined ? undefined : partsFault(kept.parts);
  if (fault !== undefined) {
    throw new TypeError(
      `[sessions] cannot keep message ${id}: ${fault.path} ${fault.reason}`
    );
  }
  return kept;
}

function withoutUndefined<T extends object>(record: T): T {
  return Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined)
  ) as T;
}

function isHarnessControlMessage(message: SessionMessage): boolean {
  return (
    message.role === "system" &&
    message.parts.length > 0 &&
    message.parts.every(
      (part) =>
        part.type === "harness_session" ||
        part.type === "harness_activity" ||
        part.type === "harness_tool" ||
        part.type === "harness_question"
    )
  );
}

export function messagesToSummarize(
  messages: SessionMessage[],
  messageId: string
): SessionMessage[] {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx === -1) {
    return [];
  }
  return messages
    .slice(0, idx)
    .filter(
      (m) =>
        !m.summarized && m.role !== "summary" && !isHarnessControlMessage(m)
    );
}

function latestActiveSummary(
  messages: SessionMessage[]
): SessionMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m !== undefined && m.role === "summary" && !m.summarized) {
      return m;
    }
  }
  return undefined;
}

function activeView(messages: SessionMessage[]): SessionMessage[] {
  const summary = latestActiveSummary(messages);
  const rest = messages.filter((m) => !m.summarized && m.role !== "summary");
  return summary ? [summary, ...rest] : rest;
}

export function foldSet(
  messages: SessionMessage[],
  messageId: string
): SessionMessage[] {
  const pending = messagesToSummarize(messages, messageId);
  if (pending.length === 0) {
    return [];
  }
  const prior = latestActiveSummary(messages);
  return prior ? [prior, ...pending] : pending;
}

function newSessionRecord(
  input: CreateSessionInput = {},
  now: number = Date.now(),
  id: () => string = generateId
): SessionRecord {
  return {
    createdAt: now,
    id: input.id ?? id(),
    parentMessageId: input.parentMessageId ?? null,
    parentSessionId: input.parentSessionId ?? null,
    ...(input.recursionDepth === undefined
      ? {}
      : { recursionDepth: input.recursionDepth }),
    status: "active",
    title: input.title ?? null,
    updatedAt: now,
  };
}

function patchSessionRecord(
  current: SessionRecord,
  patch: UpdateSessionInput,
  now: number = Date.now()
): SessionRecord {
  return {
    ...current,
    ...(patch.title === undefined ? {} : { title: patch.title }),
    ...(patch.status === undefined ? {} : { status: patch.status }),
    updatedAt: Math.max(current.updatedAt, now),
  };
}

function newSessionMessage(
  input: CreateMessageInput,
  now: number = Date.now(),
  id: () => string = generateId
): SessionMessage {
  return {
    createdAt: now,
    id: id(),
    ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    parts: input.parts,
    role: input.role,
    sessionId: input.sessionId,
    status: input.status ?? "complete",
    ...(input.summarized === undefined ? {} : { summarized: input.summarized }),
    updatedAt: now,
  };
}

function patchSessionMessage(
  current: SessionMessage,
  patch: UpdateMessageInput,
  now: number = systemClock()
): SessionMessage {
  const { metadata: currentMetadata, ...rest } = current;
  let nextMetadata: MessageMetadata | undefined;
  if (patch.metadata === undefined) {
    nextMetadata = currentMetadata;
  } else if (patch.metadata === null) {
    nextMetadata = undefined;
  } else {
    nextMetadata = mergeMetadata(currentMetadata, patch.metadata, {
      label: "metadata",
    });
  }
  return {
    ...rest,
    ...(patch.parts === undefined ? {} : { parts: patch.parts }),
    ...(patch.status === undefined ? {} : { status: patch.status }),
    ...(nextMetadata === undefined ? {} : { metadata: nextMetadata }),
    ...(patch.summarized === undefined ? {} : { summarized: patch.summarized }),
    updatedAt: Math.max(current.updatedAt, now),
  };
}
