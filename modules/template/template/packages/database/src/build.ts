import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "./schema";

export function createSchemaOnlyDatabase() {
  return drizzle({ client: new Database(":memory:"), schema });
}
