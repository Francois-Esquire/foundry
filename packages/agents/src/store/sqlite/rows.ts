import { ownedEvents } from "@foundry/lib/plain-json";
import {
  joinFieldPath,
  RecordFault,
  storableNumber,
  storableText,
  UNSTORABLE_TEXT,
} from "@foundry/lib/sqlite";
import type {
  SessionChangeEvent,
  SessionMessage,
  SessionRecord,
} from "../../schema";
import type { SessionStoreWrite } from "../index";
import type { agentMessages, agentSessions } from "../tables";
import { keptMessage, keptSession } from "./records";

export interface RawSessionRow {
  readonly createdAt: unknown;
  readonly id: string;
  readonly parentMessageId: unknown;
  readonly parentSessionId: unknown;
  readonly recursionDepth: unknown;
  readonly revision: unknown;
  readonly status: unknown;
  readonly title: unknown;
  readonly updatedAt: unknown;
}

export interface RawMessageRow {
  readonly createdAt: unknown;
  readonly id: string;
  readonly metadata: unknown;
  readonly parts: unknown;
  readonly role: unknown;
  readonly sessionId: string;
  readonly status: unknown;
  readonly summarized: unknown;
  readonly updatedAt: unknown;
}

export function sessionOf(row: RawSessionRow, scope: string): SessionRecord {
  const what = `session ${JSON.stringify(row.id)} in scope ${JSON.stringify(scope)}`;
  return checked(what, () =>
    keptSession({
      createdAt: row.createdAt,
      id: row.id,
      parentMessageId: row.parentMessageId,
      parentSessionId: row.parentSessionId,
      ...(row.recursionDepth === null
        ? {}
        : { recursionDepth: row.recursionDepth }),
      ...(row.revision === null ? {} : { revision: row.revision }),
      status: row.status,
      title: row.title,
      updatedAt: row.updatedAt,
    })
  );
}

export function messageOf(row: RawMessageRow, scope: string): SessionMessage {
  const what = `message ${JSON.stringify(row.id)} of session ${JSON.stringify(row.sessionId)} in scope ${JSON.stringify(scope)}`;
  const parts = parsed(row.parts, "parts", what);
  const metadata =
    row.metadata === null ? undefined : parsed(row.metadata, "metadata", what);
  const summarized = summarizedOf(row.summarized, what);
  return checked(what, () =>
    keptMessage({
      createdAt: row.createdAt,
      id: row.id,
      ...(metadata === undefined ? {} : { metadata }),
      parts,
      role: row.role,
      sessionId: row.sessionId,
      status: row.status,
      ...(summarized === undefined ? {} : { summarized }),
      updatedAt: row.updatedAt,
    })
  );
}

function checked<T>(what: string, decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    if (error instanceof RecordFault) {
      throw unreadable(what, `field ${error.path} ${error.reason}`, error);
    }
    throw error;
  }
}

function summarizedOf(value: unknown, what: string): boolean | undefined {
  switch (value) {
    case null:
      return undefined;
    case 0:
      return false;
    case 1:
      return true;
    default:
      throw unreadable(
        what,
        `column summarized holds ${describe(value)}, not 0, 1 or NULL`
      );
  }
}

function parsed(text: unknown, column: string, what: string): unknown {
  if (typeof text !== "string") {
    throw unreadable(
      what,
      `column ${column} holds ${describe(text)}, not JSON text`
    );
  }
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw unreadable(
      what,
      `column ${column} holds text that is not JSON (${cause instanceof Error ? cause.message : String(cause)})`,
      cause
    );
  }
}

function describe(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "an array";
  }
  if (typeof value === "object" && value !== null) {
    return "an object";
  }
  return String(value);
}

function unreadable(what: string, fault: string, cause?: unknown): Error {
  return new Error(`SqliteSessionStore cannot read ${what}: ${fault}`, {
    cause,
  });
}

export type SessionRow = typeof agentSessions.$inferSelect;

export type UnplacedMessageRow = Omit<
  typeof agentMessages.$inferSelect,
  "position"
>;

export interface OwnedWrite {
  readonly expectedRevision?: Readonly<Record<string, number | null>>;
  readonly messages: readonly UnplacedMessageRow[];
  readonly sessions: readonly SessionRow[];
  readonly write: SessionStoreWrite;
}

export function owned(scope: string, write: SessionStoreWrite): OwnedWrite {
  const taken = captured(write);
  const messages = taken.putMessages ?? [];
  const sessions = taken.putSessions ?? [];
  return {
    ...(taken.expectedRevision === undefined
      ? {}
      : { expectedRevision: taken.expectedRevision }),
    messages: messages.map((message) => ({
      createdAt: message.createdAt,
      id: message.id,
      metadata: message.metadata ?? null,
      parts: message.parts,
      role: message.role,
      scope,
      sessionId: message.sessionId,
      status: message.status,
      summarized: message.summarized ?? null,
      updatedAt: message.updatedAt,
    })),
    sessions: sessions.map((session) => ({
      createdAt: session.createdAt,
      id: session.id,
      parentMessageId: session.parentMessageId ?? null,
      parentSessionId: session.parentSessionId ?? null,
      recursionDepth: session.recursionDepth ?? null,
      revision: session.revision ?? null,
      scope,
      status: session.status,
      title: session.title,
      updatedAt: session.updatedAt,
    })),
    write: taken,
  };
}

export function captured(write: SessionStoreWrite): SessionStoreWrite {
  const sessions = write.putSessions?.map((session, index) =>
    stored(`putSessions[${index}]`, () => keptSession(session))
  );
  const messages = write.putMessages?.map((message, index) =>
    stored(`putMessages[${index}]`, () => keptMessage(message))
  );
  const expectedRevision =
    write.expectedRevision === undefined
      ? undefined
      : stored("expectedRevision", () =>
          keptExpectedRevision(write.expectedRevision)
        );
  const events = ownedEvents<SessionChangeEvent>(write.events);
  return {
    ...(events === undefined ? {} : { events }),
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    ...(messages === undefined ? {} : { putMessages: messages }),
    ...(sessions === undefined ? {} : { putSessions: sessions }),
  };
}

function keptExpectedRevision(
  value: unknown
): Readonly<Record<string, number | null>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RecordFault("", "must be a record of session revisions");
  }
  const out: Record<string, number | null> = {};
  for (const [sessionId, revision] of Object.entries(value)) {
    if (!storableText(sessionId)) {
      throw new RecordFault(sessionId, UNSTORABLE_TEXT);
    }
    if (
      revision !== null &&
      (typeof revision !== "number" ||
        !storableNumber(revision) ||
        !Number.isSafeInteger(revision) ||
        revision < 0)
    ) {
      throw new RecordFault(
        sessionId,
        "must be null or a non-negative safe integer"
      );
    }
    out[sessionId] = revision;
  }
  return out;
}

function stored<T>(at: string, keep: () => T): T {
  try {
    return keep();
  } catch (error) {
    if (error instanceof RecordFault) {
      throw new RangeError(
        `SqliteSessionStore cannot store ${joinFieldPath(at, error.path)}: ${error.reason}`,
        { cause: error }
      );
    }
    throw error;
  }
}
