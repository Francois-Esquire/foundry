import { applyMigrations } from "~/database/migrate-core";
import { initializeDatabase } from "~/database/open";
import type { StoreDatabase } from "~/database/types";

export interface OpenedStore {
  close(): void;
  readonly database: StoreDatabase;
  readonly file?: string;
}

export interface MarblesStore {
  open(): Promise<OpenedStore>;
}

export function sqliteStore(target: string | StoreDatabase): MarblesStore {
  if (typeof target === "string") {
    return { open: () => initializeDatabase(target) };
  }
  return {
    open: async () => {
      await applyMigrations(target);
      return { close: () => undefined, database: target };
    },
  };
}
