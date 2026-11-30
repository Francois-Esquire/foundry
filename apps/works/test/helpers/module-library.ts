import { join } from "node:path";
import { JsonArtifactStore } from "@foundry/artifacts/node";
import type { ArtifactStore } from "@foundry/artifacts/store";
import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityCatalog,
} from "@foundry/modules/gateway";
import type { SourceSaves } from "~/main/execution/source-evidence";
import {
  createModulePersistence,
  type ModulePersistence,
  openSqliteModulePersistence,
} from "~/main/modules/artifact-store";
import {
  createModuleRecords,
  type ModuleLibrary,
  type ModuleRecords,
  type ModuleRecordsOptions,
  savingLibrary,
} from "~/main/modules/library";

export function emptyCapabilityCatalog(): ModuleCapabilityCatalog {
  return createModuleCapabilityCatalog({
    generation: 1,
    registrations: [],
  });
}

export async function openModuleLibrary(
  userData: string,
  options: Partial<ModuleRecordsOptions> = {}
): Promise<
  ModuleRecords & { close(): void; readonly persistence: ModulePersistence }
> {
  const persistence = await openSqliteModulePersistence(
    new JsonArtifactStore({
      path: join(userData, "modules", "artifacts.json"),
    }),
    { databasePath: join(userData, "modules", "modules.sqlite") }
  );
  const records = createModuleRecords(persistence, {
    catalog: options.catalog ?? emptyCapabilityCatalog(),
    ...(options.sourceLimits === undefined
      ? {}
      : { sourceLimits: options.sourceLimits }),
  });
  return {
    ...records,
    close: () => persistence.close(),
    persistence,
  };
}

function isModulePersistence(
  value: ArtifactStore | ModulePersistence
): value is ModulePersistence {
  return (
    "modules" in value && "artifacts" in value && "registeredArtifacts" in value
  );
}

export function createModuleLibrary(
  storeOrPersistence: ArtifactStore | ModulePersistence,
  options: Partial<ModuleRecordsOptions> & { readonly saves?: SourceSaves } = {}
): ModuleLibrary {
  const persistence = isModulePersistence(storeOrPersistence)
    ? storeOrPersistence
    : createModulePersistence(storeOrPersistence);
  const saves: SourceSaves = options.saves ?? {
    admit: () => Promise.resolve(),
    run: async (save, commit) => {
      const { value } = await commit(
        {
          actor: save.actor,
          at: new Date().toISOString(),
          kind: save.kind,
          ...(save.actor === "build" ? { parentRunId: save.builtBy } : {}),
          runId: `inline-${crypto.randomUUID()}`,
        },
        () => undefined
      );
      return value;
    },
  };
  return savingLibrary(
    createModuleRecords(persistence, {
      catalog: options.catalog ?? emptyCapabilityCatalog(),
      ...(options.sourceLimits === undefined
        ? {}
        : { sourceLimits: options.sourceLimits }),
    }),
    saves,
    (_moduleId, operation) => operation()
  );
}
