import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "./schema";

/**
 * A Drizzle instance carrying the schema and no Data Space, for tooling that
 * derives artifacts from the table definitions. The Release build runs before
 * any Installation exists, so it has no database file to open.
 */
export function createSchemaOnlyDatabase() {
  return drizzle({ client: new Database(":memory:"), schema });
}
