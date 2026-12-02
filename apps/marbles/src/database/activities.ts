import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { asBusy } from "~/database/busy";
import { marblesHarnessActivities } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import type {
  ActivityLoadQuery,
  ActivityRecord,
  ActivityStore,
} from "~/lib/sandbox/activities";
import { activityRecordSchema } from "~/lib/sandbox/activities";

const ACTIVE_STATUSES = ["running", "waiting"] as const;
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
    const rows = await this.#database
      .select({ record: marblesHarnessActivities.record })
      .from(marblesHarnessActivities)
      .where(
        and(
          eq(marblesHarnessActivities.scope, this.#scope),
          inArray(marblesHarnessActivities.status, ACTIVE_STATUSES)
        )
      );
    return parseRows(rows);
  }

  async #loadForRuns(
    runIds: readonly string[],
    includeActive: boolean
  ): Promise<readonly ActivityRecord[]> {
    const byKey = new Map<string, ActivityRecord>();
    const collect = (
      rows: readonly { readonly key: string; readonly record: unknown }[]
    ) => {
      for (const row of rows) {
        const parsed = activityRecordSchema.safeParse(row.record);
        if (parsed.success) {
          byKey.set(row.key, parsed.data);
        }
      }
    };
    if (includeActive) {
      collect(
        await this.#database
          .select({
            key: marblesHarnessActivities.key,
            record: marblesHarnessActivities.record,
          })
          .from(marblesHarnessActivities)
          .where(
            and(
              eq(marblesHarnessActivities.scope, this.#scope),
              inArray(marblesHarnessActivities.status, ACTIVE_STATUSES)
            )
          )
      );
    }
    for (let index = 0; index < runIds.length; index += RUN_ID_BATCH) {
      const batch = runIds.slice(index, index + RUN_ID_BATCH);
      collect(
        await this.#database
          .select({
            key: marblesHarnessActivities.key,
            record: marblesHarnessActivities.record,
          })
          .from(marblesHarnessActivities)
          .where(
            and(
              eq(marblesHarnessActivities.scope, this.#scope),
              inArray(marblesHarnessActivities.runId, batch)
            )
          )
      );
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
          runId: kept.source.runId,
          scope: this.#scope,
          status: kept.event.status,
        })
        .onConflictDoUpdate({
          set: {
            record: kept,
            revision: sql`excluded.revision`,
            runId: sql`excluded.run_id`,
            status: sql`excluded.status`,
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
