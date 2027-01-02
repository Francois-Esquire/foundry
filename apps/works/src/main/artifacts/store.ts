import { mkdir } from "node:fs/promises";
import { type ArtifactSubstrate, Artifacts } from "@foundry/artifacts";
import { blobFiles } from "@foundry/artifacts/node";
import {
  type ArtifactDatabase,
  pruneOrphanBlobFiles,
  SqliteArtifactStore,
} from "@foundry/artifacts/store/sqlite";
import type { EventRecorder } from "@foundry/events/binding";
import { sql } from "drizzle-orm";
import { confineArtifactSubstrate, confinedFileReader } from "./confinement";

const ARTIFACT_DDL = [
  `CREATE TABLE IF NOT EXISTS "artifacts" (
    "archived_at" integer,
    "content_id" text,
    "created_at" integer NOT NULL,
    "id" text NOT NULL,
    "id_lower" text NOT NULL,
    "id_order" blob NOT NULL,
    "metadata" text NOT NULL,
    "name" text NOT NULL,
    "name_lower" text NOT NULL,
    "published_at" integer,
    "scope" text NOT NULL,
    "status" text NOT NULL,
    "text_units" text NOT NULL,
    "type" text NOT NULL,
    "type_lower" text NOT NULL,
    "updated_at" integer NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE INDEX IF NOT EXISTS "artifacts_scope_created" ON "artifacts" ("scope", "created_at", "id_order")`,
  `CREATE INDEX IF NOT EXISTS "artifacts_scope_type_created" ON "artifacts" ("scope", "type", "created_at", "id_order")`,
  `CREATE TABLE IF NOT EXISTS "artifact_contents" (
    "artifact_id" text NOT NULL,
    "created_at" integer NOT NULL,
    "digest" text NOT NULL,
    "frozen_at" integer,
    "id" text NOT NULL,
    "metadata" text NOT NULL,
    "revision" integer NOT NULL,
    "scope" text NOT NULL,
    "state" text NOT NULL,
    "tag" text,
    "tree" text NOT NULL,
    "updated_at" integer NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE INDEX IF NOT EXISTS "artifact_contents_scope_artifact" ON "artifact_contents" ("scope", "artifact_id", "id")`,
  `CREATE INDEX IF NOT EXISTS "artifact_contents_scope_artifact_tag" ON "artifact_contents" ("scope", "artifact_id", "tag")`,
  `CREATE TABLE IF NOT EXISTS "artifact_blobs" (
    "byte_length" integer NOT NULL,
    "bytes" blob,
    "chunks" text,
    "created_at" integer NOT NULL,
    "digest" text NOT NULL,
    "id" text NOT NULL,
    "path" text,
    "scope" text NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE INDEX IF NOT EXISTS "artifact_blobs_scope_digest" ON "artifact_blobs" ("scope", "digest")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "artifact_blobs_scope_path" ON "artifact_blobs" ("scope", "path")`,
  `CREATE TABLE IF NOT EXISTS "artifact_content_blobs" (
    "blob_id" text NOT NULL,
    "content_id" text NOT NULL,
    "scope" text NOT NULL,
    PRIMARY KEY ("scope", "blob_id", "content_id")
  )`,
  `CREATE INDEX IF NOT EXISTS "artifact_content_blobs_scope_content" ON "artifact_content_blobs" ("scope", "content_id")`,
  `CREATE TABLE IF NOT EXISTS "artifact_blob_chunks" (
    "blob_id" text NOT NULL,
    "chunk_id" text NOT NULL,
    "scope" text NOT NULL,
    PRIMARY KEY ("scope", "chunk_id", "blob_id")
  )`,
  `CREATE INDEX IF NOT EXISTS "artifact_blob_chunks_scope_blob" ON "artifact_blob_chunks" ("scope", "blob_id")`,
] as const;

const WORKS_ARTIFACTS_SCOPE = "works-artifacts";
const STARTUP_ORPHAN_GRACE_MS = 60_000;

export interface OpenWorksArtifactsOptions {
  readonly allowedFileRoots?: readonly string[];
  readonly blobDirectory: string;
  readonly database: ArtifactDatabase;
  readonly events?: EventRecorder;
  readonly maxFileBytes?: number;
  readonly onOpen?: (artifacts: Artifacts) => Promise<void>;
  readonly scope?: string;
}

async function ensureArtifactTables(database: ArtifactDatabase): Promise<void> {
  for (const statement of ARTIFACT_DDL) {
    await database.run(sql.raw(statement));
  }
}

export async function openWorksArtifacts(
  options: OpenWorksArtifactsOptions
): Promise<ArtifactSubstrate> {
  await mkdir(options.blobDirectory, { mode: 0o700, recursive: true });
  await ensureArtifactTables(options.database);
  const store = new SqliteArtifactStore({
    database: options.database,
    ...(options.events ? { events: options.events } : {}),
    exactTotal: true,
    scope: options.scope ?? WORKS_ARTIFACTS_SCOPE,
  });
  const files = blobFiles(options.blobDirectory);
  const artifacts = new Artifacts({
    fileReader: confinedFileReader(options.allowedFileRoots),
    files,
    ...(options.maxFileBytes === undefined
      ? {}
      : { maxFileBytes: options.maxFileBytes }),
    store,
  });
  await pruneOrphanBlobFiles({
    database: options.database,
    files,
    orphanGraceMs: STARTUP_ORPHAN_GRACE_MS,
  });
  await artifacts.recover();
  await options.onOpen?.(artifacts);
  return confineArtifactSubstrate(artifacts, options.allowedFileRoots);
}
