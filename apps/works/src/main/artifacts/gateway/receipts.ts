import type { ArtifactId, ContentId } from "@foundry/artifacts";
import type { SqliteDatabase } from "@foundry/lib/sqlite";
import type { InstallationId } from "@foundry/modules";
import { and, eq, lte, sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export type ArtifactMutationOperation = "create" | "save";
export type ArtifactEvidenceState = "recorded" | "recovery-required";

export interface StoredCreateReceipt {
  readonly artifactId: ArtifactId;
  readonly bytes: number;
  readonly contentId: ContentId;
  readonly digest: string;
  readonly evidence: ArtifactEvidenceState;
  readonly inputDigest: string;
  readonly path: string;
  readonly updatedAt: string;
}

export interface StoredSaveReceipt {
  readonly bytes: number;
  readonly contentId: ContentId;
  readonly digest: string;
  readonly evidence: ArtifactEvidenceState;
  readonly inputDigest: string;
  readonly updatedAt: string;
}

export interface ArtifactReceiptMap {
  readonly create: StoredCreateReceipt;
  readonly save: StoredSaveReceipt;
}

export interface ArtifactReceiptStore {
  get<Op extends ArtifactMutationOperation>(
    installationId: InstallationId,
    operation: Op,
    request: string
  ): Promise<ArtifactReceiptMap[Op] | null>;
  put<Op extends ArtifactMutationOperation>(
    installationId: InstallationId,
    operation: Op,
    request: string,
    receipt: ArtifactReceiptMap[Op]
  ): Promise<void>;
}

export interface ArtifactReceiptRetentionOptions {
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

const DEFAULT_RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_RECEIPTS = 10_000;
const DEFAULT_RECEIPT_SCOPE = "works-artifact-receipts";

const worksArtifactReceipts = sqliteTable(
  "works_artifact_receipts",
  {
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    installationId: text("installation_id").notNull(),
    operation: text("operation").notNull(),
    receipt: text("receipt").notNull(),
    request: text("request").notNull(),
    scope: text("scope").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scope,
        table.installationId,
        table.operation,
        table.request,
      ],
    }),
    index("works_artifact_receipts_scope_expires").on(
      table.scope,
      table.expiresAt
    ),
    index("works_artifact_receipts_scope_created").on(
      table.scope,
      table.createdAt
    ),
  ]
);

const RECEIPTS_DDL = [
  `CREATE TABLE IF NOT EXISTS "works_artifact_receipts" (
    "created_at" integer NOT NULL,
    "expires_at" integer NOT NULL,
    "installation_id" text NOT NULL,
    "operation" text NOT NULL,
    "receipt" text NOT NULL,
    "request" text NOT NULL,
    "scope" text NOT NULL,
    PRIMARY KEY ("scope", "installation_id", "operation", "request")
  )`,
  `CREATE INDEX IF NOT EXISTS "works_artifact_receipts_scope_expires" ON "works_artifact_receipts" ("scope", "expires_at")`,
  `CREATE INDEX IF NOT EXISTS "works_artifact_receipts_scope_created" ON "works_artifact_receipts" ("scope", "created_at")`,
] as const;

function memoryKey(
  installationId: InstallationId,
  operation: ArtifactMutationOperation,
  request: string
): string {
  return `${installationId}\u0000${operation}\u0000${request}`;
}

export class MemoryArtifactReceiptStore implements ArtifactReceiptStore {
  readonly #entries = new Map<
    string,
    {
      readonly expiresAt: number;
      readonly receipt: StoredCreateReceipt | StoredSaveReceipt;
    }
  >();
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #ttlMs: number;

  constructor(options: ArtifactReceiptRetentionOptions = {}) {
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_RECEIPTS;
    this.#now = options.now ?? (() => Date.now());
    this.#ttlMs = options.ttlMs ?? DEFAULT_RECEIPT_TTL_MS;
  }

  get<Op extends ArtifactMutationOperation>(
    installationId: InstallationId,
    operation: Op,
    request: string
  ): Promise<ArtifactReceiptMap[Op] | null> {
    const key = memoryKey(installationId, operation, request);
    const entry = this.#entries.get(key);
    if (entry === undefined) {
      return Promise.resolve(null);
    }
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return Promise.resolve(null);
    }
    return Promise.resolve(entry.receipt as ArtifactReceiptMap[Op]);
  }

  put<Op extends ArtifactMutationOperation>(
    installationId: InstallationId,
    operation: Op,
    request: string,
    receipt: ArtifactReceiptMap[Op]
  ): Promise<void> {
    const now = this.#now();
    const key = memoryKey(installationId, operation, request);
    this.#entries.delete(key);
    this.#entries.set(key, { expiresAt: now + this.#ttlMs, receipt });
    if (this.#entries.size > this.#maxEntries) {
      for (const [candidate, stored] of this.#entries) {
        if (stored.expiresAt <= now) {
          this.#entries.delete(candidate);
        }
      }
      while (this.#entries.size > this.#maxEntries) {
        const oldest = this.#entries.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        this.#entries.delete(oldest);
      }
    }
    return Promise.resolve();
  }
}

export interface SqliteArtifactReceiptStoreOptions
  extends ArtifactReceiptRetentionOptions {
  readonly database: SqliteDatabase;
  readonly scope?: string;
}

export class SqliteArtifactReceiptStore implements ArtifactReceiptStore {
  readonly #database: SqliteDatabase;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #scope: string;
  readonly #ttlMs: number;

  constructor(options: SqliteArtifactReceiptStoreOptions) {
    this.#database = options.database;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_RECEIPTS;
    this.#now = options.now ?? (() => Date.now());
    this.#scope = options.scope ?? DEFAULT_RECEIPT_SCOPE;
    this.#ttlMs = options.ttlMs ?? DEFAULT_RECEIPT_TTL_MS;
  }

  async get<Op extends ArtifactMutationOperation>(
    installationId: InstallationId,
    operation: Op,
    request: string
  ): Promise<ArtifactReceiptMap[Op] | null> {
    const [row] = await this.#database
      .select({
        expiresAt: worksArtifactReceipts.expiresAt,
        receipt: worksArtifactReceipts.receipt,
      })
      .from(worksArtifactReceipts)
      .where(
        and(
          eq(worksArtifactReceipts.scope, this.#scope),
          eq(worksArtifactReceipts.installationId, installationId),
          eq(worksArtifactReceipts.operation, operation),
          eq(worksArtifactReceipts.request, request)
        )
      )
      .limit(1);
    if (row === undefined) {
      return null;
    }
    if (row.expiresAt <= this.#now()) {
      await this.#database
        .delete(worksArtifactReceipts)
        .where(
          and(
            eq(worksArtifactReceipts.scope, this.#scope),
            eq(worksArtifactReceipts.installationId, installationId),
            eq(worksArtifactReceipts.operation, operation),
            eq(worksArtifactReceipts.request, request)
          )
        );
      return null;
    }
    return JSON.parse(row.receipt) as ArtifactReceiptMap[Op];
  }

  async put<Op extends ArtifactMutationOperation>(
    installationId: InstallationId,
    operation: Op,
    request: string,
    receipt: ArtifactReceiptMap[Op]
  ): Promise<void> {
    const now = this.#now();
    const expiresAt = now + this.#ttlMs;
    const encoded = JSON.stringify(receipt);
    await this.#database.transaction(async (transaction) => {
      await transaction
        .insert(worksArtifactReceipts)
        .values({
          createdAt: now,
          expiresAt,
          installationId,
          operation,
          receipt: encoded,
          request,
          scope: this.#scope,
        })
        .onConflictDoUpdate({
          set: {
            createdAt: now,
            expiresAt,
            receipt: encoded,
          },
          target: [
            worksArtifactReceipts.scope,
            worksArtifactReceipts.installationId,
            worksArtifactReceipts.operation,
            worksArtifactReceipts.request,
          ],
        });
      await transaction
        .delete(worksArtifactReceipts)
        .where(
          and(
            eq(worksArtifactReceipts.scope, this.#scope),
            lte(worksArtifactReceipts.expiresAt, now)
          )
        );
      await transaction.run(
        sql`DELETE FROM "works_artifact_receipts" WHERE rowid IN (
          SELECT rowid FROM "works_artifact_receipts"
          WHERE "scope" = ${this.#scope}
          ORDER BY "created_at" DESC, rowid DESC
          LIMIT -1 OFFSET ${this.#maxEntries}
        )`
      );
    });
  }
}

export async function openSqliteArtifactReceiptStore(
  options: SqliteArtifactReceiptStoreOptions
): Promise<SqliteArtifactReceiptStore> {
  for (const statement of RECEIPTS_DDL) {
    await options.database.run(sql.raw(statement));
  }
  return new SqliteArtifactReceiptStore(options);
}
