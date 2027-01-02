import { applyMigrations } from "~/database/migrate-core";
import { initializeDatabase } from "~/database/open";
import type { StoreDatabase } from "~/database/types";
import { exportHostFiles } from "~/database/upgrade";

export interface OpenedStore {
  close(): void;
  readonly database: StoreDatabase;
  readonly file?: string;
}

export interface MarblesStore {
  open(state?: string): Promise<OpenedStore>;
}

export function sqliteStore(target: string | StoreDatabase): MarblesStore {
  if (typeof target === "string") {
    return {
      open: (state) => initializeDatabase(target, state ? { state } : {}),
    };
  }
  return {
    open: async (state) => {
      await applyMigrations(target, {
        exportHostFiles: (tx) => exportHostFiles(tx, state),
      });
      return { close: () => undefined, database: target };
    },
  };
}
