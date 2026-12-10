import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createSchemaOnlyDatabase } from "@module/database/build";
import { buildSchema } from "drizzle-graphql";
import { printSchema } from "graphql";

const output = "generated/schema.graphql";
await mkdir(dirname(output), { recursive: true });
await writeFile(
  output,
  printSchema(buildSchema(createSchemaOnlyDatabase()).schema),
);
