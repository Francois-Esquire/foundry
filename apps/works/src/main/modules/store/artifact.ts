import {
  type ArtifactCursor,
  type ArtifactId,
  type ArtifactResolved,
  type ArtifactSubstrate,
  type ContentId,
  contentIdSchema,
} from "@foundry/artifacts";
import { byCodeUnit } from "@foundry/lib/ordering";
import { toIsoString, toTimestamp } from "@foundry/lib/time";
import {
  INSTALLATION_STATUSES,
  type Installation,
  type InstallationId,
  installationIdSchema,
  installationSchema,
  MODULE_MIME,
  type Module,
  type ModuleId,
  ModuleStoreConflictError,
  moduleIdSchema,
  parseModuleManifest,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type {
  InstallationListQuery,
  ManifestListQuery,
  ModuleListQuery,
  ModuleStore,
  ModuleStorePage,
  ModuleStoreWrite,
  StoredInstallation,
  StoredManifest,
} from "@foundry/modules/store";
import { z } from "zod";

class ModuleStoreCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModuleStoreCorruptionError";
  }
}

export interface ArtifactModuleStore extends ModuleStore {
  moduleArtifacts(): Promise<readonly ArtifactResolved[]>;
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

const moduleMetadataSchema = z.object({
  installations: z.record(z.string(), z.unknown()).optional(),
  moduleId: moduleIdSchema,
  retainedManifests: z.record(contentIdSchema, z.unknown()).optional(),
});

interface ModuleRecord {
  readonly artifact: ArtifactResolved;
  readonly installations: Map<InstallationId, StoredInstallation>;
  readonly module: Module;
  readonly rawInstallations: Map<InstallationId, unknown>;
  readonly retained: Map<ContentId, unknown>;
}

export interface ArtifactModuleStoreOptions {
  readonly skipped?: (error: ModuleStoreCorruptionError) => void;
}

export function createArtifactModuleStore(
  artifacts: ArtifactSubstrate,
  options: ArtifactModuleStoreOptions = {}
): ArtifactModuleStore {
  const skipped = options.skipped ?? (() => undefined);

  async function allModuleArtifacts(): Promise<ArtifactResolved[]> {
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

  function parseInstallations(
    moduleId: ModuleId,
    installations: Record<string, unknown> | undefined
  ): {
    readonly rawInstallations: Map<InstallationId, unknown>;
    readonly validInstallations: Map<InstallationId, StoredInstallation>;
  } {
    const validInstallations = new Map<InstallationId, StoredInstallation>();
    const rawInstallations = new Map<InstallationId, unknown>();
    for (const [key, raw] of Object.entries(installations ?? {})) {
      const parsedId = installationIdSchema.safeParse(key);
      if (!parsedId.success) {
        continue;
      }
      rawInstallations.set(parsedId.data, raw);
      const parsed = parseSingleInstallation(moduleId, parsedId.data, key, raw);
      if (parsed !== null) {
        validInstallations.set(parsedId.data, parsed);
      }
    }
    return { rawInstallations, validInstallations };
  }

  function parseSingleInstallation(
    moduleId: ModuleId,
    id: InstallationId,
    key: string,
    raw: unknown
  ): StoredInstallation | null {
    const envelope = storedInstallationEnvelopeSchema.safeParse(raw);
    if (
      !envelope.success ||
      envelope.data.installation.id !== id ||
      envelope.data.installation.moduleId !== moduleId
    ) {
      skipped(
        new ModuleStoreCorruptionError(
          `Installation ${key} on Module ${moduleId} is unreadable`
        )
      );
      return null;
    }
    const inst = envelope.data.installation;
    const activeStatus =
      inst.status === "starting" ||
      inst.status === "active" ||
      inst.status === "detached" ||
      inst.status === "failed";
    const normalized = installationSchema.safeParse({
      containerId: inst.containerId,
      contentId: inst.contentId,
      createdAt: inst.createdAt,
      enabled: inst.enabled ?? activeStatus,
      generation: inst.generation,
      holder: inst.holder ?? null,
      id: inst.id,
      leaseExpiresAt: inst.leaseExpiresAt ?? null,
      moduleId: inst.moduleId,
      runtimeInstanceId: inst.runtimeInstanceId ?? null,
      startAttempts: inst.startAttempts,
      status: inst.status,
      updatedAt: inst.updatedAt,
    });
    if (!normalized.success) {
      skipped(
        new ModuleStoreCorruptionError(
          `Installation ${key} on Module ${moduleId} does not match the installation lifecycle schema`
        )
      );
      return null;
    }
    return { installation: Object.freeze(normalized.data) };
  }

  function parseRetainedManifests(
    retainedManifests: Record<string, unknown> | undefined
  ): Map<ContentId, unknown> {
    const retained = new Map<ContentId, unknown>();
    for (const [contentId, manifest] of Object.entries(
      retainedManifests ?? {}
    )) {
      const parsedContentId = contentIdSchema.safeParse(contentId);
      if (parsedContentId.success) {
        retained.set(parsedContentId.data, manifest);
      }
    }
    return retained;
  }

  function parseArtifactRecord(
    artifact: ArtifactResolved
  ): ModuleRecord | null {
    if (artifact.metadata.moduleId === undefined) {
      return null;
    }
    if (!moduleIdSchema.safeParse(artifact.metadata.moduleId).success) {
      skipped(
        new ModuleStoreCorruptionError(
          `Module Artifact ${artifact.id} has an invalid Module id`
        )
      );
      return null;
    }
    const parsed = moduleMetadataSchema.safeParse(artifact.metadata);
    if (!parsed.success) {
      skipped(
        new ModuleStoreCorruptionError(
          `Artifact ${artifact.id} has unreadable Module metadata`
        )
      );
      return null;
    }
    const { moduleId, installations, retainedManifests } = parsed.data;
    const { rawInstallations, validInstallations } = parseInstallations(
      moduleId,
      installations
    );
    return {
      artifact,
      installations: validInstallations,
      module: Object.freeze({ artifactId: artifact.id, id: moduleId }),
      rawInstallations,
      retained: parseRetainedManifests(retainedManifests),
    };
  }

  async function loadRecords(): Promise<Map<ModuleId, ModuleRecord>> {
    const map = new Map<ModuleId, ModuleRecord>();
    const duplicated = new Set<ModuleId>();
    for (const artifact of await allModuleArtifacts()) {
      const record = parseArtifactRecord(artifact);
      if (record === null) {
        continue;
      }
      const moduleId = record.module.id;
      if (map.has(moduleId) || duplicated.has(moduleId)) {
        duplicated.add(moduleId);
        map.delete(moduleId);
        skipped(
          new ModuleStoreCorruptionError(
            `Module ${moduleId} appears on more than one Artifact`
          )
        );
        continue;
      }
      map.set(moduleId, record);
    }
    return map;
  }

  function encodeInstallation(inst: Installation) {
    return {
      installation: {
        containerId: inst.containerId,
        contentId: inst.contentId,
        createdAt: toIsoString(inst.createdAt),
        enabled: inst.enabled,
        generation: inst.generation,
        holder: inst.holder,
        id: inst.id,
        leaseExpiresAt:
          inst.leaseExpiresAt === null
            ? null
            : toIsoString(inst.leaseExpiresAt),
        moduleId: inst.moduleId,
        runtimeInstanceId: inst.runtimeInstanceId,
        startAttempts: inst.startAttempts,
        status: inst.status,
        updatedAt: toIsoString(inst.updatedAt),
      },
    };
  }

  async function saveRecord(record: ModuleRecord): Promise<void> {
    const installations: Record<string, unknown> = {};
    for (const [id, raw] of record.rawInstallations) {
      installations[id] = raw;
    }
    for (const [id, stored] of record.installations) {
      installations[id] = encodeInstallation(stored.installation);
    }
    const retainedManifests: Record<string, unknown> = {};
    for (const [contentId, manifest] of record.retained) {
      retainedManifests[contentId] = manifest;
    }
    await artifacts.patchArtifactMetadata(record.artifact.id, {
      installations,
      moduleId: record.module.id,
      retainedManifests,
    });
  }

  function findInstallation(
    records: ReadonlyMap<ModuleId, ModuleRecord>,
    id: InstallationId
  ): {
    readonly record: ModuleRecord;
    readonly stored: StoredInstallation;
  } | null {
    for (const record of records.values()) {
      const stored = record.installations.get(id);
      if (stored !== undefined) {
        return { record, stored };
      }
    }
    return null;
  }

  function checkLeasePreconditions(
    records: ReadonlyMap<ModuleId, ModuleRecord>,
    leases: NonNullable<
      NonNullable<ModuleStoreWrite["preconditions"]>["installationLeases"]
    >
  ): void {
    for (const [id, expected] of Object.entries(leases)) {
      const found = findInstallation(records, id as InstallationId);
      if (found === null) {
        throw new ModuleStoreConflictError(`Installation ${id} is missing`);
      }
      const { generation, holder, leaseExpiresAt } = found.stored.installation;
      if (generation !== expected.generation) {
        throw new ModuleStoreConflictError(
          `Installation ${id} generation is ${generation}, not ${expected.generation}`
        );
      }
      if (expected.holder !== undefined && holder !== expected.holder) {
        throw new ModuleStoreConflictError(`Installation ${id} holder changed`);
      }
      if (
        expected.leaseExpiresAt !== undefined &&
        leaseExpiresAt !== expected.leaseExpiresAt
      ) {
        throw new ModuleStoreConflictError(`Installation ${id} lease changed`);
      }
    }
  }

  function checkPreconditions(
    records: ReadonlyMap<ModuleId, ModuleRecord>,
    write: ModuleStoreWrite
  ): void {
    const { preconditions } = write;
    if (preconditions === undefined) {
      return;
    }
    for (const [id, expected] of Object.entries(
      preconditions.moduleArtifactIds ?? {}
    )) {
      const actual = records.get(id as ModuleId)?.module.artifactId ?? null;
      if (actual !== expected) {
        throw new ModuleStoreConflictError(
          `Module ${id} precondition failed: expected artifact ${String(expected)}, found ${String(actual)}`
        );
      }
    }
    for (const [id, expected] of Object.entries(
      preconditions.installationGenerations ?? {}
    )) {
      const actual =
        findInstallation(records, id as InstallationId)?.stored.installation
          .generation ?? null;
      if (actual !== expected) {
        throw new ModuleStoreConflictError(
          `Installation ${id} generation is ${String(actual)}, not ${String(expected)}`
        );
      }
    }
    if (preconditions.installationLeases !== undefined) {
      checkLeasePreconditions(records, preconditions.installationLeases);
    }
  }

  async function applyPutModules(
    records: Map<ModuleId, ModuleRecord>,
    dirty: Set<ModuleRecord>,
    modules: readonly Module[]
  ): Promise<void> {
    for (const module of modules) {
      const existing = records.get(module.id);
      if (existing) {
        if (existing.module.artifactId !== module.artifactId) {
          throw new ModuleStoreConflictError(
            `Module ${module.id} belongs to Artifact ${existing.module.artifactId}`
          );
        }
        continue;
      }
      const artifact = await artifacts.get(module.artifactId);
      if (artifact === null || artifact.type !== MODULE_MIME) {
        throw new ModuleStoreConflictError(
          `Artifact ${module.artifactId} is not a Module Artifact`
        );
      }
      if (
        artifact.metadata.moduleId !== undefined &&
        artifact.metadata.moduleId !== module.id
      ) {
        throw new ModuleStoreConflictError(
          `Artifact ${module.artifactId} already belongs to Module ${String(artifact.metadata.moduleId)}`
        );
      }
      const created: ModuleRecord = {
        artifact,
        installations: new Map(),
        module: Object.freeze({
          artifactId: module.artifactId,
          id: module.id,
        }),
        rawInstallations: new Map(),
        retained: new Map(),
      };
      records.set(module.id, created);
      dirty.add(created);
    }
  }

  function applyManifestChanges(
    records: Map<ModuleId, ModuleRecord>,
    dirty: Set<ModuleRecord>,
    write: ModuleStoreWrite
  ): void {
    for (const manifest of write.putManifests ?? []) {
      const record = records.get(manifest.moduleId);
      if (!record) {
        throw new ModuleStoreConflictError(
          `Module ${manifest.moduleId} is not registered`
        );
      }
      record.retained.set(manifest.contentId, manifest.manifest);
      dirty.add(record);
    }
    for (const contentId of write.deleteManifests ?? []) {
      for (const record of records.values()) {
        if (record.retained.delete(contentId)) {
          dirty.add(record);
        }
      }
    }
  }

  function applyInstallationChanges(
    records: Map<ModuleId, ModuleRecord>,
    dirty: Set<ModuleRecord>,
    write: ModuleStoreWrite
  ): void {
    for (const stored of write.putInstallations ?? []) {
      const record = records.get(stored.installation.moduleId);
      if (!record) {
        throw new ModuleStoreConflictError(
          `Module ${stored.installation.moduleId} is not registered`
        );
      }
      record.installations.set(stored.installation.id, stored);
      record.rawInstallations.delete(stored.installation.id);
      dirty.add(record);
    }
    for (const id of write.deleteInstallations ?? []) {
      const found = findInstallation(records, id);
      if (found) {
        found.record.installations.delete(id);
        found.record.rawInstallations.delete(id);
        dirty.add(found.record);
      }
    }
  }

  function slicePage<T>(
    items: readonly T[],
    query: { readonly after?: number; readonly limit: number }
  ): ModuleStorePage<T> {
    const start = query.after ?? 0;
    const slice = items.slice(start, start + query.limit);
    const next = start + slice.length;
    return {
      items: slice,
      ...(next < items.length ? { next } : {}),
    };
  }

  return {
    async commit(write: ModuleStoreWrite): Promise<void> {
      await artifacts.transaction(async () => {
        const records = await loadRecords();
        checkPreconditions(records, write);
        const dirty = new Set<ModuleRecord>();
        const deletedModules = new Set<ArtifactId>();

        await applyPutModules(records, dirty, write.putModules ?? []);
        applyManifestChanges(records, dirty, write);
        applyInstallationChanges(records, dirty, write);

        for (const moduleId of write.deleteModules ?? []) {
          const record = records.get(moduleId);
          if (record) {
            records.delete(moduleId);
            dirty.delete(record);
            deletedModules.add(record.artifact.id);
          }
        }

        for (const record of dirty) {
          await saveRecord(record);
        }
        for (const artifactId of deletedModules) {
          await artifacts.patchArtifactMetadata(artifactId, {
            installations: undefined,
            moduleId: undefined,
            retainedManifests: undefined,
          });
        }
      });
    },
    durability: "commit",
    async getInstallation(
      id: InstallationId
    ): Promise<StoredInstallation | null> {
      const records = await loadRecords();
      return findInstallation(records, id)?.stored ?? null;
    },
    async getManifest(contentId: ContentId): Promise<StoredManifest | null> {
      const records = await loadRecords();
      for (const record of records.values()) {
        const raw = record.retained.get(contentId);
        if (raw !== undefined) {
          return {
            contentId,
            manifest: parseModuleManifest(raw),
            moduleId: record.module.id,
          };
        }
      }
      return null;
    },
    async getModule(id: ModuleId): Promise<Module | null> {
      return (await loadRecords()).get(id)?.module ?? null;
    },
    async listInstallations(
      query: InstallationListQuery
    ): Promise<ModuleStorePage<StoredInstallation>> {
      const records = await loadRecords();
      const items: StoredInstallation[] = [];
      for (const record of records.values()) {
        if (
          query.moduleId !== undefined &&
          record.module.id !== query.moduleId
        ) {
          continue;
        }
        items.push(...record.installations.values());
      }
      items.sort(byCodeUnit((stored) => stored.installation.id));
      return slicePage(items, query);
    },
    async listManifests(
      query: ManifestListQuery = {}
    ): Promise<readonly StoredManifest[]> {
      const records = await loadRecords();
      const items: StoredManifest[] = [];
      for (const record of records.values()) {
        if (
          query.moduleId !== undefined &&
          record.module.id !== query.moduleId
        ) {
          continue;
        }
        for (const [contentId, raw] of record.retained) {
          try {
            items.push({
              contentId,
              manifest: parseModuleManifest(raw),
              moduleId: record.module.id,
            });
          } catch {
            skipped(
              new ModuleStoreCorruptionError(
                `Retained manifest ${contentId} on Module ${record.module.id} is unreadable`
              )
            );
          }
        }
      }
      return items.sort(byCodeUnit((item) => item.contentId));
    },
    async listModules(
      query: ModuleListQuery
    ): Promise<ModuleStorePage<Module>> {
      const records = await loadRecords();
      const items = [...records.values()]
        .map((record) => record.module)
        .filter(
          (module) =>
            query.artifactId === undefined ||
            module.artifactId === query.artifactId
        )
        .sort(byCodeUnit((module) => module.id));
      return slicePage(items, query);
    },
    async moduleArtifacts(): Promise<readonly ArtifactResolved[]> {
      const records = await loadRecords();
      return [...records.values()].map((record) => record.artifact);
    },
  };
}
