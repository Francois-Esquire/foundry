import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import { asBusy } from "~/database/busy";
import { marblesHarnessActivities } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import type {
  ActivityLoadQuery,
  ActivityRecord,
  ActivityStore,
} from "~/lib/sandbox/activities";
import { activityRecordSchema } from "~/lib/sandbox/activities";

const RUN_ID_BATCH = 400;

export interface DatabaseActivityStoreOptions {
  readonly database: StoreDatabase;
  readonly scope: string;
}

function parseRows(
  rows: readonly { readonly record: unknown }[]
): ActivityRecord[] {
  return rows.flatMap(({ record }) => {
    const parsed = activityRecordSchema.safeParse(record);
    return parsed.success ? [parsed.data] : [];
  });
}

export class DatabaseActivityStore implements ActivityStore {
  readonly #database: StoreDatabase;
  readonly #scope: string;

  constructor(options: DatabaseActivityStoreOptions) {
    this.#database = options.database;
    this.#scope = options.scope;
  }

  load(query?: ActivityLoadQuery): Promise<readonly ActivityRecord[]> {
    return asBusy(async () => {
      if (query === undefined) {
        return await this.#loadAll();
      }
      const includeActive = query.includeActive === true;
      const runIds = [...new Set(query.runIds ?? [])];
      if (!includeActive && runIds.length === 0) {
        return [];
      }
      if (runIds.length === 0) {
        return await this.#loadActive();
      }
      return await this.#loadForRuns(runIds, includeActive);
    });
  }

  async #loadAll(): Promise<readonly ActivityRecord[]> {
    const rows = await this.#database
      .select({ record: marblesHarnessActivities.record })
      .from(marblesHarnessActivities)
      .where(eq(marblesHarnessActivities.scope, this.#scope));
    return parseRows(rows);
  }

  async #loadActive(): Promise<readonly ActivityRecord[]> {
    const activeCondition = sql`json_extract(${marblesHarnessActivities.record}, '$.event.status') in ('running', 'waiting')`;
    const rows = await this.#database
      .select({ record: marblesHarnessActivities.record })
      .from(marblesHarnessActivities)
      .where(
        and(eq(marblesHarnessActivities.scope, this.#scope), activeCondition)
      );
    return parseRows(rows);
  }

  async #loadForRuns(
    runIds: readonly string[],
    includeActive: boolean
  ): Promise<readonly ActivityRecord[]> {
    const activeCondition = sql`json_extract(${marblesHarnessActivities.record}, '$.event.status') in ('running', 'waiting')`;
    const runIdExpr = sql<string>`json_extract(${marblesHarnessActivities.record}, '$.source.runId')`;
    const byKey = new Map<string, ActivityRecord>();
    for (let index = 0; index < runIds.length; index += RUN_ID_BATCH) {
      const batch = runIds.slice(index, index + RUN_ID_BATCH);
      const runCondition = inArray(runIdExpr, batch);
      const filter =
        includeActive && index === 0
          ? or(activeCondition, runCondition)
          : runCondition;
      const rows = await this.#database
        .select({
          key: marblesHarnessActivities.key,
          record: marblesHarnessActivities.record,
        })
        .from(marblesHarnessActivities)
        .where(and(eq(marblesHarnessActivities.scope, this.#scope), filter));
      for (const row of rows) {
        const parsed = activityRecordSchema.safeParse(row.record);
        if (parsed.success) {
          byKey.set(row.key, parsed.data);
        }
      }
    }
    return [...byKey.values()];
  }

  put(key: string, record: ActivityRecord): Promise<void> {
    const kept = activityRecordSchema.parse(record);
    return asBusy(async () => {
      await this.#database
        .insert(marblesHarnessActivities)
        .values({
          key,
          record: kept,
          revision: kept.event.revision,
          scope: this.#scope,
        })
        .onConflictDoUpdate({
          set: {
            record: kept,
            revision: sql`excluded.revision`,
          },
          setWhere: lt(
            marblesHarnessActivities.revision,
            sql`excluded.revision`
          ),
          target: [
            marblesHarnessActivities.scope,
            marblesHarnessActivities.key,
          ],
        });
    });
  }
}
