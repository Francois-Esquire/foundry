import type { ModuleId } from "./domain";
import { ModuleStoreConflictError } from "./errors";
import type {
  Installation,
  InstallationFields,
  Module,
  StoredManifest,
} from "./records";
import { installationSchema } from "./records";
import type {
  ModuleStore,
  ModuleStoreDurability,
  ModuleStorePage,
  ModuleStorePageQuery,
} from "./store";
import { plainCopy } from "./store/captured";

const STORE_PAGE_LIMIT = 500;

export interface InputShape {
  readonly [field: string]:
    | "data"
    | "value"
    | InputShape
    | readonly [InputShape];
}

export const MODULE_SHAPE = { artifactId: "value", id: "value" } as const;
export const TARGET_SHAPE = {
  expectedGeneration: "value",
  installationId: "value",
} as const;
export const TRANSITION_SHAPE = {
  ...TARGET_SHAPE,
  now: "value",
} as const;
export const VERSION_SHAPE = {
  artifactId: "value",
  contentId: "value",
  moduleId: "value",
} as const;
export const PAGE_SHAPE = { cursor: "value", limit: "value" } as const;

export function ownedInput<T>(input: unknown, shape: InputShape): T {
  return structuredClone(readInput(input, shape, "input")) as T;
}

function readInput(
  input: unknown,
  shape: InputShape,
  at: string
): Record<string, unknown> {
  if (typeof input !== "object" || input === null) {
    throw new TypeError(`${at} must be an object`);
  }
  const read: Record<string, unknown> = {};
  for (const [field, kind] of Object.entries(shape)) {
    const value: unknown = Reflect.get(input, field);
    if (value === undefined) {
      continue;
    }
    const fieldAt = `${at}.${field}`;
    if (kind === "value") {
      read[field] = value;
    } else if (kind === "data") {
      read[field] = plainCopy(value, fieldAt);
    } else if (isListShape(kind)) {
      if (!Array.isArray(value)) {
        throw new TypeError(`${fieldAt} must be an array`);
      }
      read[field] = Array.from({ length: value.length }, (_, index) =>
        readInput(value[index], kind[0], `${fieldAt}[${index}]`)
      );
    } else {
      read[field] = readInput(value, kind, fieldAt);
    }
  }
  return read;
}

function isListShape(
  kind: InputShape | readonly [InputShape]
): kind is readonly [InputShape] {
  return Array.isArray(kind);
}

export function withoutTransaction(
  view: ModuleStore,
  durability: ModuleStoreDurability
): ModuleStore {
  const { listInstallationsPage, listManifestsPage, listModulesPage } = view;
  return {
    commit: (write) => view.commit(write),
    durability: view.durability ?? durability,
    getInstallation: (id) => view.getInstallation(id),
    getManifest: (contentId) => view.getManifest(contentId),
    getModule: (id) => view.getModule(id),
    listInstallations: (query) => view.listInstallations(query),
    ...(listInstallationsPage === undefined
      ? {}
      : {
          listInstallationsPage: (query) =>
            listInstallationsPage.call(view, query),
        }),
    listManifests: (query) => view.listManifests(query),
    ...(listManifestsPage === undefined
      ? {}
      : {
          listManifestsPage: (query) => listManifestsPage.call(view, query),
        }),
    listModules: (query) => view.listModules(query),
    ...(listModulesPage === undefined
      ? {}
      : {
          listModulesPage: (query) => listModulesPage.call(view, query),
        }),
  };
}

export async function allManifests(
  store: ModuleStore,
  moduleId?: ModuleId
): Promise<readonly StoredManifest[]> {
  const { listManifestsPage } = store;
  if (listManifestsPage === undefined) {
    return store.listManifests(moduleId === undefined ? {} : { moduleId });
  }
  const items: StoredManifest[] = [];
  let cursor: string | undefined;
  do {
    const result = await listManifestsPage.call(store, {
      ...(cursor === undefined ? {} : { cursor }),
      limit: STORE_PAGE_LIMIT,
      ...(moduleId === undefined ? {} : { moduleId }),
    });
    items.push(...result.items);
    cursor = result.nextCursor;
  } while (cursor !== undefined);
  return items;
}

export async function mapPageErrors<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof RangeError) {
      throw new ModuleStoreConflictError(error.message, { cause: error });
    }
    throw error;
  }
}

export async function everything<T>(
  list: (query: ModuleStorePageQuery) => Promise<ModuleStorePage<T>>
): Promise<T[]> {
  const items: T[] = [];
  let after: number | undefined;
  do {
    const read = await list(
      after === undefined
        ? { limit: STORE_PAGE_LIMIT }
        : { after, limit: STORE_PAGE_LIMIT }
    );
    items.push(...read.items);
    after = read.next;
  } while (after !== undefined);
  return items;
}

export function copyModule(value: Module): Module {
  return Object.freeze({ artifactId: value.artifactId, id: value.id });
}

export function copyInstallation(value: InstallationFields): Installation {
  return Object.freeze(
    installationSchema.parse({
      containerId: value.containerId,
      contentId: value.contentId,
      createdAt: value.createdAt,
      enabled: value.enabled,
      generation: value.generation,
      holder: value.holder,
      id: value.id,
      leaseExpiresAt: value.leaseExpiresAt,
      moduleId: value.moduleId,
      runtimeInstanceId: value.runtimeInstanceId,
      startAttempts: value.startAttempts,
      status: value.status,
      updatedAt: value.updatedAt,
    })
  );
}
