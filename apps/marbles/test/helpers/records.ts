import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { and, asc, eq, sql } from "drizzle-orm";
import { ChangeRecorder } from "~/database/changes";
import type { MarblesDatabase } from "~/database/open";
import { initializeDatabase } from "~/database/open";
import { marblesDeliveries } from "~/database/tables";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { stateDatabase } from "~/layout";
import type { DeliveryRecord } from "~/lib/events/store";

export interface TestMachine {
  close(): void;
  readonly database: MarblesDatabase;
  deliveries(
    state: string,
    source?: string
  ): Promise<readonly DeliveryRecord[]>;
  records(state: string): DatabaseWorkspaceRecords;
  readonly root: string;
  workspace(): string;
}

export async function testMachine(): Promise<TestMachine> {
  const root = mkdtempSync(join(tmpdir(), "marbles-machine-"));
  const database = await initializeDatabase(stateDatabase(root));
  const deliveries = async (
    state: string,
    source?: string
  ): Promise<DeliveryRecord[]> => {
    const scope = basename(state);
    const rows = await database.database
      .select({ record: marblesDeliveries.record })
      .from(marblesDeliveries)
      .where(
        and(
          sql`exists (select 1 from json_each(${marblesDeliveries.record}, '$.receivers') where value = ${scope})`,
          source === undefined
            ? undefined
            : eq(marblesDeliveries.source, source)
        )
      )
      .orderBy(asc(marblesDeliveries.recordedAt), asc(sql`rowid`));
    return rows.map((row) => row.record as DeliveryRecord);
  };
  return {
    close: () => database.close(),
    database,
    deliveries,
    records: (state) =>
      new DatabaseWorkspaceRecords({
        changes: new ChangeRecorder(basename(state)),
        database: database.database,
        liveness: NODE_OWNER_LIVENESS,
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
