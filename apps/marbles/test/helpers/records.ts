import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  marblesEventReceivers,
  marblesEvents,
} from "@foundry/events/store/tables";
import { and, asc, eq } from "drizzle-orm";
import { ChangeRecorder } from "~/database/changes";
import type { MarblesDatabase } from "~/database/open";
import { initializeDatabase } from "~/database/open";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import type { MarblesEvent, MarblesEventData } from "~/lib/events/source";
import { databasePath } from "~/paths";

interface StoredEventSummary {
  readonly event: MarblesEvent;
  readonly failedAt: number | null;
  readonly id: string;
  readonly recordedAt: number;
  readonly scope: string;
  readonly source: string;
}

export interface TestMachine {
  close(): void;
  readonly database: MarblesDatabase;
  deliveries(
    state: string,
    source?: string
  ): Promise<readonly StoredEventSummary[]>;
  records(state: string): DatabaseWorkspaceRecords;
  readonly root: string;
  workspace(): string;
}

export async function testMachine(): Promise<TestMachine> {
  const root = mkdtempSync(join(tmpdir(), "marbles-machine-"));
  const database = await initializeDatabase(databasePath(root));
  const deliveries = async (
    state: string,
    source?: string
  ): Promise<StoredEventSummary[]> => {
    const scope = basename(state);
    const rows = await database.database
      .select({
        data: marblesEvents.data,
        failedAt: marblesEvents.failedAt,
        id: marblesEvents.id,
        recordedAt: marblesEvents.recordedAt,
        scope: marblesEvents.scope,
        source: marblesEvents.source,
        timestamp: marblesEvents.timestamp,
        type: marblesEvents.type,
      })
      .from(marblesEvents)
      .innerJoin(
        marblesEventReceivers,
        and(
          eq(marblesEventReceivers.eventScope, marblesEvents.scope),
          eq(marblesEventReceivers.eventId, marblesEvents.id),
          eq(marblesEventReceivers.scope, scope)
        )
      )
      .where(
        source === undefined ? undefined : eq(marblesEvents.source, source)
      )
      .orderBy(asc(marblesEvents.recordedAt), asc(marblesEvents.sequence));
    return rows.map((row) => ({
      event: {
        data: row.data as MarblesEventData,
        id: row.id,
        scope: row.scope,
        timestamp: row.timestamp,
        type: row.type,
      },
      failedAt: row.failedAt,
      id: row.id,
      recordedAt: row.recordedAt,
      scope: row.scope,
      source: row.source,
    }));
  };
  return {
    close: () => database.close(),
    database,
    deliveries,
    records: (state) =>
      new DatabaseWorkspaceRecords({
        changes: new ChangeRecorder(basename(state)),
        database: database.database,
        scope: basename(state),
      }),
    root,
    workspace() {
      const dir = mkdtempSync(join(root, "ws-"));
      mkdirSync(dir, { recursive: true });
      return dir;
    },
  };
}
