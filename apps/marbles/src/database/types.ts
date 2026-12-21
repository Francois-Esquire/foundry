import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";

export type StoreDatabase = BaseSQLiteDatabase<"async", unknown> & {
  batch?: <U extends BatchItem<"sqlite">, T extends readonly [U, ...U[]]>(
    batch: T
  ) => Promise<BatchResponse<T>>;
};
