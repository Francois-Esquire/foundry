import {
  type ArtifactCursor,
  type ArtifactResolved,
  type ArtifactSubstrate,
  Artifacts,
  type BlobFiles,
  type ContentId,
  contentIdSchema,
} from "@foundry/artifacts";
import type { ArtifactStore } from "@foundry/artifacts/store";
import { Authorization } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { toTimestamp } from "@foundry/lib/time";
import {
  INSTALLATION_STATUSES,
  installationIdSchema,
  installationSchema,
  MODULE_MIME,
  type Module,
  type ModuleId,
  Modules,
  moduleIdSchema,
  parseModuleManifest,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type {
  ModuleStore,
  StoredInstallation,
  StoredManifest,
} from "@foundry/modules/store";
import { MemoryModuleStore } from "@foundry/modules/store/memory";
import {
  type ModuleDatabase,
  SqliteModuleStore,
} from "@foundry/modules/store/sqlite";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  openWorksAuthorization,
  type WorksAuthorization,
} from "~/main/authorization";

const MODULES_DDL = [
  `CREATE TABLE IF NOT EXISTS "module_positions" (
    "next" integer NOT NULL,
    "scope" text NOT NULL,
    PRIMARY KEY ("scope")
  )`,
  `CREATE TABLE IF NOT EXISTS "modules" (
    "artifact_id" text NOT NULL,
    "id" text NOT NULL,
    "position" integer NOT NULL,
    "scope" text NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE INDEX IF NOT EXISTS "modules_scope_position" ON "modules" ("scope", "position")`,
  `CREATE INDEX IF NOT EXISTS "modules_scope_artifact" ON "modules" ("scope", "artifact_id")`,
  `CREATE TABLE IF NOT EXISTS "module_manifests" (
    "content_id" text NOT NULL,
    "manifest" text NOT NULL,
    "module_id" text NOT NULL,
    "position" integer NOT NULL,
    "scope" text NOT NULL,
    PRIMARY KEY ("scope", "content_id")
  )`,
  `CREATE INDEX IF NOT EXISTS "module_manifests_scope_position" ON "module_manifests" ("scope", "position")`,
  `CREATE INDEX IF NOT EXISTS "module_manifests_scope_module_content" ON "module_manifests" ("scope", "module_id", "content_id")`,
  `CREATE TABLE IF NOT EXISTS "module_installations" (
    "container_id" text,
    "content_id" text NOT NULL,
    "created_at" integer NOT NULL,
    "enabled" integer NOT NULL,
    "generation" integer NOT NULL,
    "holder" text,
    "id" text NOT NULL,
    "lease_expires_at" integer,
    "module_id" text NOT NULL,
    "position" integer NOT NULL,
    "runtime_instance_id" text,
    "scope" text NOT NULL,
    "start_attempts" integer NOT NULL,
    "status" text NOT NULL,
    "updated_at" integer NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE INDEX IF NOT EXISTS "module_installations_scope_position" ON "module_installations" ("scope", "position")`,
  `CREATE INDEX IF NOT EXISTS "module_installations_scope_module" ON "module_installations" ("scope", "module_id", "position")`,
  `CREATE INDEX IF NOT EXISTS "module_installations_scope_module_id" ON "module_installations" ("scope", "module_id", "id")`,
] as const;

export interface RegisteredModuleArtifact {
  readonly artifact: ArtifactResolved;
  readonly moduleId: ModuleId;
}

export interface ModulePersistence {
  readonly artifacts: ArtifactSubstrate;
  readonly authorization: Authorization;
  close(): void;
  readonly modules: Modules;
  registeredArtifact(
    moduleId: string
  ): Promise<RegisteredModuleArtifact | null>;
  registeredArtifacts(): Promise<readonly RegisteredModuleArtifact[]>;
  readonly store: ModuleStore;
}

export interface ModulePersistenceOptions {
  readonly authority?: Pick<WorksAuthorization, "authorization" | "store">;
  readonly files?: BlobFiles;
  readonly maxFileBytes?: number;
  readonly moduleStore?: ModuleStore;
  readonly onClose?: () => void;
}

export interface OpenSqliteModulePersistenceOptions {
  readonly authority?: WorksAuthorization;
  readonly databasePath?: string;
  readonly files?: BlobFiles;
  readonly maxFileBytes?: number;
  readonly skipped?: (error: Error) => void;
}

async function ensureModuleTables(database: ModuleDatabase): Promise<void> {
  for (const statement of MODULES_DDL) {
    await database.run(sql.raw(statement));
  }
}

export function createModulePersistence(
  artifactStore: ArtifactStore,
  options: ModulePersistenceOptions = {}
): ModulePersistence {
  const artifacts = new Artifacts({
    store: artifactStore,
    ...(options.files === undefined ? {} : { files: options.files }),
    ...(options.maxFileBytes === undefined
      ? {}
      : { maxFileBytes: options.maxFileBytes }),
  });
  const moduleStore = options.moduleStore ?? new MemoryModuleStore();
  const authority =
    options.authority ??
    (() => {
      const store = new MemoryAuthorizationStore();
      return { authorization: new Authorization({ store }), store };
    })();
  const modules = new Modules({
    artifactOfContent: async (contentId) =>
      (await artifacts.getContent(contentId))?.artifactId ?? null,
    authorization: authority.authorization,
    authorizationStore: authority.store,
    store: moduleStore,
  });

  async function registeredArtifact(
    moduleId: string
  ): Promise<RegisteredModuleArtifact | null> {
    const parsed = moduleIdSchema.safeParse(moduleId);
    if (!parsed.success) {
      return null;
    }
    const module = await modules.getModule(parsed.data);
    if (!module) {
      return null;
    }
    const artifact = await artifacts.get(module.artifactId);
    return artifact ? { artifact, moduleId: module.id } : null;
  }

  async function registeredArtifacts(): Promise<
    readonly RegisteredModuleArtifact[]
  > {
    const allModules: Module[] = [];
    let after: number | undefined;
    for (;;) {
      const page = await moduleStore.listModules({
        ...(after === undefined ? {} : { after }),
        limit: 200,
      });
      allModules.push(...page.items);
      if (page.next === undefined) {
        break;
      }
      after = page.next;
    }
    const resolved = await Promise.all(
      allModules.map(async (module) => {
        const artifact = await artifacts.get(module.artifactId);
        return artifact ? { artifact, moduleId: module.id } : null;
      })
    );
    return resolved.filter(
      (entry): entry is RegisteredModuleArtifact => entry !== null
    );
  }

  return Object.freeze({
    artifacts,
    authorization: modules.authorization,
    close() {
      options.onClose?.();
    },
    modules,
    registeredArtifact,
    registeredArtifacts,
    store: moduleStore,
  });
}

export async function openSqliteModulePersistence(
  artifactStore: ArtifactStore,
  options: OpenSqliteModulePersistenceOptions
): Promise<ModulePersistence> {
  let ownedAuthority: WorksAuthorization | undefined;
  let { authority } = options;
  if (authority === undefined) {
    if (options.databasePath === undefined) {
      throw new Error(
        "openSqliteModulePersistence requires an authority or databasePath"
      );
    }
    ownedAuthority = await openWorksAuthorization(options.databasePath);
    authority = ownedAuthority;
  }
  try {
    await ensureModuleTables(authority.database);
    const moduleStore = new SqliteModuleStore({
      database: authority.database,
      scope: authority.scope,
    });
    const persistence = createModulePersistence(artifactStore, {
      authority,
      ...(options.files === undefined ? {} : { files: options.files }),
      ...(options.maxFileBytes === undefined
        ? {}
        : { maxFileBytes: options.maxFileBytes }),
      moduleStore,
      onClose: () => {
        ownedAuthority?.close();
      },
    });
    await persistence.artifacts.recover({ pruneOrphanFiles: true });
    await migrateLegacyModuleMetadata(
      persistence.artifacts,
      moduleStore,
      options.skipped ??
        ((error) => {
          process.stderr.write(`Module records skipped: ${error.message}\n`);
        })
    );
    return persistence;
  } catch (error) {
    ownedAuthority?.close();
    throw error;
  }
}

const timestampSchema = z
  .union([z.number().int().nonnegative(), z.iso.datetime()])
  .transform((value) => toTimestamp(value));

const legacyStatusSchema = z
  .enum([...INSTALLATION_STATUSES, "disabled"])
  .transform((status) => (status === "disabled" ? ("idle" as const) : status));

const storedInstallationRecordSchema = z.object({
  containerId: z.string().min(1).nullable(),
  contentId: contentIdSchema,
  createdAt: timestampSchema,
  enabled: z.boolean().optional(),
  generation: z.number().int().nonnegative(),
  holder: z.string().min(1).nullable().optional(),
  id: installationIdSchema,
  leaseExpiresAt: timestampSchema.nullable().optional(),
  moduleId: moduleIdSchema,
  runtimeInstanceId: runtimeInstanceIdSchema.nullable().optional(),
  startAttempts: z.number().int().nonnegative(),
  status: legacyStatusSchema,
  updatedAt: timestampSchema,
});

const storedInstallationEnvelopeSchema = z.object({
  installation: storedInstallationRecordSchema,
});

async function listLegacyModuleArtifacts(
  artifacts: ArtifactSubstrate
): Promise<ArtifactResolved[]> {
  const records: ArtifactResolved[] = [];
  let cursor: ArtifactCursor | undefined;
  do {
    const page = await artifacts.list({
      type: MODULE_MIME,
      ...(cursor ? { cursor } : {}),
    });
    records.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

function collectLegacyManifests(
  moduleId: ModuleId,
  retained: unknown,
  seenContentIds: Set<ContentId>,
  skipped: (error: Error) => void
): StoredManifest[] {
  if (!retained || typeof retained !== "object" || Array.isArray(retained)) {
    return [];
  }
  const manifests: StoredManifest[] = [];
  for (const [rawContentId, rawManifest] of Object.entries(retained)) {
    const parsedContentId = contentIdSchema.safeParse(rawContentId);
    if (!parsedContentId.success || seenContentIds.has(parsedContentId.data)) {
      continue;
    }
    try {
      const manifest = parseModuleManifest(rawManifest);
      seenContentIds.add(parsedContentId.data);
      manifests.push({
        contentId: parsedContentId.data,
        manifest,
        moduleId,
      });
    } catch (error) {
      skipped(
        error instanceof Error
          ? error
          : new Error(`Invalid legacy manifest for ${rawContentId}`)
      );
    }
  }
  return manifests;
}

function parseLegacyInstallation(
  moduleId: ModuleId,
  rawEntry: unknown
): StoredInstallation | null {
  const parsed = storedInstallationEnvelopeSchema.safeParse(rawEntry);
  if (!parsed.success || parsed.data.installation.moduleId !== moduleId) {
    return null;
  }
  const entry = parsed.data.installation;
  const normalized = installationSchema.safeParse({
    containerId: entry.containerId,
    contentId: entry.contentId,
    createdAt: entry.createdAt,
    enabled: entry.enabled ?? true,
    generation: entry.generation,
    id: entry.id,
    moduleId: entry.moduleId,
    runtimeInstanceId: entry.runtimeInstanceId ?? null,
    startAttempts: entry.startAttempts,
    status: entry.status,
    updatedAt: entry.updatedAt,
  });
  if (!normalized.success) {
    return null;
  }
  const hasLease =
    entry.holder !== undefined &&
    entry.holder !== null &&
    entry.leaseExpiresAt !== undefined &&
    entry.leaseExpiresAt !== null;
  return {
    installation: normalized.data,
    ...(hasLease
      ? {
          lease: {
            expiresAt: entry.leaseExpiresAt,
            holder: entry.holder,
          },
        }
      : {}),
  };
}

function collectLegacyInstallations(
  moduleId: ModuleId,
  installations: unknown
): StoredInstallation[] {
  if (
    !installations ||
    typeof installations !== "object" ||
    Array.isArray(installations)
  ) {
    return [];
  }
  const result: StoredInstallation[] = [];
  for (const rawEntry of Object.values(installations)) {
    const entry = parseLegacyInstallation(moduleId, rawEntry);
    if (entry !== null) {
      result.push(entry);
    }
  }
  return result;
}

async function migrateLegacyModuleMetadata(
  artifacts: ArtifactSubstrate,
  store: ModuleStore,
  skipped: (error: Error) => void
): Promise<void> {
  const existing = await store.listModules({ limit: 1 });
  if (existing.items.length > 0) {
    return;
  }
  const records = await listLegacyModuleArtifacts(artifacts);
  const putModules: Module[] = [];
  const putManifests: StoredManifest[] = [];
  const putInstallations: StoredInstallation[] = [];
  const seenModuleIds = new Set<ModuleId>();
  const seenContentIds = new Set<ContentId>();
  for (const artifact of records) {
    const {
      installations,
      moduleId: rawId,
      retainedManifests,
    } = artifact.metadata;
    if (rawId === undefined) {
      continue;
    }
    const parsedId = moduleIdSchema.safeParse(rawId);
    if (!parsedId.success) {
      skipped(
        new Error(`Module Artifact ${artifact.id} has an invalid Module id`)
      );
      continue;
    }
    const moduleId = parsedId.data;
    if (seenModuleIds.has(moduleId)) {
      continue;
    }
    seenModuleIds.add(moduleId);
    putModules.push({ artifactId: artifact.id, id: moduleId });
    putManifests.push(
      ...collectLegacyManifests(
        moduleId,
        retainedManifests,
        seenContentIds,
        skipped
      )
    );
    putInstallations.push(
      ...collectLegacyInstallations(moduleId, installations)
    );
  }
  if (
    putModules.length > 0 ||
    putManifests.length > 0 ||
    putInstallations.length > 0
  ) {
    await store.commit({
      ...(putInstallations.length > 0 ? { putInstallations } : {}),
      ...(putManifests.length > 0 ? { putManifests } : {}),
      ...(putModules.length > 0 ? { putModules } : {}),
    });
  }
}
