import type { ArtifactId } from "@foundry/artifacts";
import {
  describeNumber,
  storableNumber,
  storableText,
  UNSTORABLE_TEXT,
} from "@foundry/lib/sqlite";
import type { Timestamp } from "@foundry/lib/time";

import type { InstallationId, ModuleId } from "../domain";
import { ModuleStoreConflictError } from "../errors";
import type { Installation } from "../records";
import type {
  InstallationPrecondition,
  ModuleStorePreconditions,
  ModuleStoreWrite,
  StoredInstallation,
} from "./index";
import type { moduleInstallations, moduleManifests, modules } from "./tables";

export type InstallationExpectation = InstallationPrecondition | null;

export interface NormalizedPreconditions {
  readonly installations: Map<InstallationId, InstallationExpectation>;
  readonly modules: Map<ModuleId, ArtifactId | null>;
}

export function normalizePreconditions(
  preconditions: ModuleStorePreconditions | undefined
): NormalizedPreconditions {
  const installations = new Map<InstallationId, InstallationExpectation>();
  const modMap = new Map<ModuleId, ArtifactId | null>();
  if (preconditions === undefined) {
    return { installations, modules: modMap };
  }
  loadGenerationPreconditions(
    installations,
    preconditions.installationGenerations
  );
  loadLeasePreconditions(installations, preconditions.installationLeases);
  for (const [id, expected] of Object.entries(
    preconditions.moduleArtifactIds ?? {}
  )) {
    modMap.set(id as ModuleId, expected);
  }
  return { installations, modules: modMap };
}

function loadGenerationPreconditions(
  target: Map<InstallationId, InstallationExpectation>,
  generations: ModuleStorePreconditions["installationGenerations"]
): void {
  for (const [id, expected] of Object.entries(generations ?? {})) {
    if (expected !== null && !storableNumber(expected)) {
      throw new RangeError(
        `preconditions.installationGenerations[${JSON.stringify(id)}] is not storable`
      );
    }
    target.set(
      id as InstallationId,
      expected === null ? null : { generation: expected }
    );
  }
}

function loadLeasePreconditions(
  target: Map<InstallationId, InstallationExpectation>,
  leases: ModuleStorePreconditions["installationLeases"]
): void {
  for (const [id, expected] of Object.entries(leases ?? {})) {
    if (!storableNumber(expected.generation)) {
      throw new RangeError(
        `preconditions.installationLeases[${JSON.stringify(id)}].generation is not storable`
      );
    }
    if (
      expected.leaseExpiresAt !== undefined &&
      expected.leaseExpiresAt !== null &&
      !storableNumber(expected.leaseExpiresAt)
    ) {
      throw new RangeError(
        `preconditions.installationLeases[${JSON.stringify(id)}].leaseExpiresAt is not a valid timestamp`
      );
    }
    const existing = target.get(id as InstallationId);
    if (
      existing === null ||
      (existing !== undefined && existing.generation !== expected.generation)
    ) {
      throw new ModuleStoreConflictError(
        `Installation ${id} has conflicting preconditions`
      );
    }
    target.set(id as InstallationId, expected);
  }
}

export function assertInstallationMatch(
  id: InstallationId,
  row:
    | {
        readonly generation: number;
        readonly holder: string | null;
        readonly leaseExpiresAt: Timestamp | null;
      }
    | undefined,
  expected: InstallationExpectation
): void {
  if (expected === null) {
    if (row !== undefined) {
      throw new ModuleStoreConflictError(
        `Installation ${id} generation is ${String(row.generation)}, not null`
      );
    }
    return;
  }
  if (row === undefined || row.generation !== expected.generation) {
    throw new ModuleStoreConflictError(
      `Installation ${id} generation is ${String(row?.generation ?? null)}, not ${String(expected.generation)}`
    );
  }
  if (expected.holder !== undefined && row.holder !== expected.holder) {
    throw new ModuleStoreConflictError(
      `Installation ${id} holder is ${String(row.holder)}, not ${String(expected.holder)}`
    );
  }
  if (
    expected.leaseExpiresAt !== undefined &&
    row.leaseExpiresAt !== expected.leaseExpiresAt
  ) {
    throw new ModuleStoreConflictError(
      `Installation ${id} lease expiry changed`
    );
  }
}

type ModuleRow = typeof modules.$inferInsert;
type ManifestRow = typeof moduleManifests.$inferInsert;
type InstallationRow = typeof moduleInstallations.$inferInsert;

export interface Rows {
  readonly installations: readonly Omit<
    InstallationRow,
    "position" | "scope"
  >[];
  readonly manifests: readonly Omit<ManifestRow, "position" | "scope">[];
  readonly modules: readonly Omit<ModuleRow, "position" | "scope">[];
}

export function rowsOf(write: ModuleStoreWrite): Rows {
  return {
    installations: (write.putInstallations ?? []).map((stored, index) =>
      installationRow(stored, `putInstallations[${index}]`)
    ),
    manifests: (write.putManifests ?? []).map((stored, index) => {
      const at = `putManifests[${index}]`;
      return {
        contentId: text(stored.contentId, `${at}.contentId`),
        manifest: json(stored.manifest, `${at}.manifest`),
        moduleId: text(stored.moduleId, `${at}.moduleId`),
      };
    }),
    modules: (write.putModules ?? []).map((module, index) => {
      const at = `putModules[${index}]`;
      return {
        artifactId: text(module.artifactId, `${at}.artifactId`),
        id: text(module.id, `${at}.id`),
      };
    }),
  };
}

function installationRow(
  stored: StoredInstallation,
  at: string
): Omit<InstallationRow, "position" | "scope"> {
  const { installation } = stored;
  const field = (name: string) => `${at}.installation.${name}`;
  return {
    containerId:
      installation.containerId === null
        ? null
        : text(installation.containerId, field("containerId")),
    contentId: text(installation.contentId, field("contentId")),
    createdAt: integer(installation.createdAt, field("createdAt")),
    enabled: boolean(installation.enabled, field("enabled")),
    generation: integer(installation.generation, field("generation")),
    holder:
      installation.holder === null
        ? null
        : text(installation.holder, field("holder")),
    id: text(installation.id, field("id")),
    leaseExpiresAt:
      installation.leaseExpiresAt === null
        ? null
        : integer(installation.leaseExpiresAt, field("leaseExpiresAt")),
    moduleId: text(installation.moduleId, field("moduleId")),
    runtimeInstanceId:
      installation.runtimeInstanceId === null
        ? null
        : text(installation.runtimeInstanceId, field("runtimeInstanceId")),
    startAttempts: integer(installation.startAttempts, field("startAttempts")),
    status: text(installation.status, field("status")),
    updatedAt: integer(installation.updatedAt, field("updatedAt")),
  };
}

export function installationOf(
  row: Omit<typeof moduleInstallations.$inferSelect, "position" | "scope">
): StoredInstallation {
  return {
    installation: {
      containerId: row.containerId,
      contentId: row.contentId,
      createdAt: row.createdAt,
      enabled: row.enabled,
      generation: row.generation,
      holder: row.holder,
      id: row.id,
      leaseExpiresAt: row.leaseExpiresAt,
      moduleId: row.moduleId,
      runtimeInstanceId: row.runtimeInstanceId,
      startAttempts: row.startAttempts,
      status: row.status,
      updatedAt: row.updatedAt,
    } as Installation,
  };
}

function unstorable(field: string, reason: string): RangeError {
  return new RangeError(`SqliteModuleStore cannot store ${field}: ${reason}`);
}

function text<T extends string>(value: T, field: string): T {
  if (typeof value !== "string") {
    throw unstorable(field, `${describe(value)} is not text`);
  }
  if (!storableText(value)) {
    throw unstorable(field, UNSTORABLE_TEXT);
  }
  return value;
}

function boolean(value: boolean, field: string): boolean {
  if (typeof value !== "boolean") {
    throw unstorable(field, `${describe(value)} is not a boolean`);
  }
  return value;
}

function integer(value: number, field: string): number {
  if (typeof value !== "number" || !storableNumber(value)) {
    throw unstorable(
      field,
      `${describe(value)} does not read back intact from SQLite; it must be a number within ±Number.MAX_SAFE_INTEGER, and not -0`
    );
  }
  return value;
}

function jsonNumber(value: number, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    Object.is(value, -0)
  ) {
    throw unstorable(
      field,
      `${describe(value)} does not read back intact from JSON`
    );
  }
  return value;
}

function json<T>(value: T, field: string): T {
  checkJson(value, field, new Set());
  return value;
}

const PLAIN_KEY = /^[A-Za-z_$][\w$]*$/;

function checkJson(value: unknown, at: string, ancestors: Set<object>): void {
  switch (typeof value) {
    case "boolean":
    case "string":
      return;
    case "number":
      jsonNumber(value, at);
      return;
    case "object":
      if (value === null) {
        return;
      }
      checkComposite(value, at, ancestors);
      return;
    default:
      throw unstorable(at, `${describe(value)} has no JSON form`);
  }
}

function checkComposite(value: object, at: string, ancestors: Set<object>) {
  if (ancestors.has(value)) {
    throw unstorable(at, "a value that contains itself has no JSON form");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) {
          throw unstorable(
            `${at}[${index}]`,
            "a hole in an array reads back from JSON as null"
          );
        }
        checkJson(value[index], `${at}[${index}]`, ancestors);
      }
      return;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw unstorable(
        at,
        `${describe(value)} is not a plain object and does not read back intact from JSON`
      );
    }
    for (const [key, item] of Object.entries(value)) {
      const path = PLAIN_KEY.test(key)
        ? `${at}.${key}`
        : `${at}[${JSON.stringify(key)}]`;
      if (item === undefined) {
        throw unstorable(
          path,
          "a property holding undefined is left out by JSON"
        );
      }
      checkJson(item, path, ancestors);
    }
  } finally {
    ancestors.delete(value);
  }
}

export function assertAtomicNonTransactionalCommit(
  write: ModuleStoreWrite,
  rows: Rows,
  preconditions: NormalizedPreconditions
): void {
  const preconditionCount =
    preconditions.modules.size + preconditions.installations.size;
  if (preconditionCount === 0) {
    return;
  }
  const operationCount =
    (write.deleteInstallations?.length ?? 0) +
    (write.deleteManifests?.length ?? 0) +
    (write.deleteModules?.length ?? 0) +
    rows.installations.length +
    rows.manifests.length +
    rows.modules.length;
  const installationId = preconditions.installations.keys().next().value;
  const moduleId = preconditions.modules.keys().next().value;
  const predicateConsumed =
    (installationId !== undefined &&
      (write.deleteInstallations?.includes(installationId) ||
        rows.installations.some((row) => row.id === installationId))) ||
    (moduleId !== undefined &&
      (write.deleteModules?.includes(moduleId) ||
        rows.modules.some((row) => row.id === moduleId)));
  if (preconditionCount > 1 || operationCount > 1 || !predicateConsumed) {
    throw new ModuleStoreConflictError(
      "Non-transactional SQLite mode only supports atomic single-operation conditional commits"
    );
  }
}

function describe(value: unknown): string {
  if (typeof value === "number") {
    return describeNumber(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? "an invalid Date"
      : value.toISOString();
  }
  if (typeof value === "object" && value !== null) {
    const name = Object.getPrototypeOf(value)?.constructor?.name;
    return typeof name === "string" && name.length > 0 ? name : "an object";
  }
  return String(value);
}
