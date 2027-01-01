import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

import * as schema from "./schema";

const filesPath = process.env.FOUNDRY_FILES_PATH;
const configuredPath =
  filesPath === undefined
    ? process.env.FOUNDRY_MODULE_DATA_PATH
    : join(filesPath, "data.sqlite");
const path =
  configuredPath ??
  fileURLToPath(new URL("../.data/data.sqlite", import.meta.url));
mkdirSync(dirname(path), { recursive: true });

const migrationsFolder = ["./drizzle", "../drizzle"]
  .map((candidate) => fileURLToPath(new URL(candidate, import.meta.url)))
  .find((candidate) => existsSync(candidate));
if (migrationsFolder === undefined) {
  throw new Error("Module database migrations are missing");
}

function openDatabase(): Database {
  const client = new Database(path);
  client.exec("PRAGMA journal_mode=WAL");
  return client;
}

let client: Database;
try {
  client = openDatabase();
} catch (error) {
  const corrupt =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "SQLITE_CORRUPT";
  if (configuredPath !== undefined || !corrupt) {
    throw error;
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${path}${suffix}`, { force: true });
  }
  client = openDatabase();
}

export const db = drizzle({ client, schema });

migrate(db, { migrationsFolder });
