import {
  describeNumber,
  storableNumber,
  storableText,
  UNSTORABLE_TEXT,
} from "@foundry/lib/sqlite";

import type { ModuleStoreWrite, StoredInstallation } from "./index";
import type { moduleInstallations, moduleManifests, modules } from "./tables";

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
    createdAt: instant(installation.createdAt, field("createdAt")),
    generation: integer(installation.generation, field("generation")),
    holder:
      installation.holder === null
        ? null
        : text(installation.holder, field("holder")),
    id: text(installation.id, field("id")),
    leaseExpiresAt:
      installation.leaseExpiresAt === null
        ? null
        : instant(installation.leaseExpiresAt, field("leaseExpiresAt")),
    moduleId: text(installation.moduleId, field("moduleId")),
    runtimeInstanceId:
      installation.runtimeInstanceId === null
        ? null
        : text(installation.runtimeInstanceId, field("runtimeInstanceId")),
    startAttempts: integer(installation.startAttempts, field("startAttempts")),
    status: text(installation.status, field("status")),
    updatedAt: instant(installation.updatedAt, field("updatedAt")),
  };
}

export function installationOf(
  row: Omit<typeof moduleInstallations.$inferSelect, "position" | "scope">
): StoredInstallation {
  return {
    installation: {
      containerId: row.containerId,
      contentId: row.contentId,
      createdAt: new Date(row.createdAt),
      generation: row.generation,
      holder: row.holder,
      id: row.id,
      leaseExpiresAt:
        row.leaseExpiresAt === null ? null : new Date(row.leaseExpiresAt),
      moduleId: row.moduleId,
      runtimeInstanceId: row.runtimeInstanceId,
      startAttempts: row.startAttempts,
      status: row.status,
      updatedAt: new Date(row.updatedAt),
    },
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

function instant(value: Date, field: string): string {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw unstorable(field, `${describe(value)} is not a valid Date`);
  }
  return value.toISOString();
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
