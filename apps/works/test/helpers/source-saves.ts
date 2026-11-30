import type { WorksExecution } from "~/main/execution/contract";
import {
  SourceEvidence,
  type SourceSaves,
} from "~/main/execution/source-evidence";
import type { ModulePersistence } from "~/main/modules/artifact-store";
import { createModuleRecords } from "~/main/modules/library";
import {
  type LocalModulePersistenceOptions,
  openLocalModuleLibrary,
  openLocalModulePersistence,
} from "~/main/modules/local-library";
import { emptyCapabilityCatalog } from "./module-library";

export const unrecordedSaves: SourceSaves = {
  admit: () => Promise.resolve(),
  async run(save, commit) {
    const { value } = await commit(
      {
        actor: save.actor,
        at: new Date().toISOString(),
        kind: save.kind,
        runId: "unrecorded",
      },
      () => undefined
    );
    return value;
  },
};

function recordedSaves(
  execution: Pick<WorksExecution, "dispatch" | "runs">,
  persistence: ModulePersistence
): SourceEvidence {
  return new SourceEvidence({
    execution,
    registeredArtifact: persistence.registeredArtifact,
    registeredArtifacts: persistence.registeredArtifacts,
  });
}

export async function openTestLocalLibrary(
  root: string,
  options: LocalModulePersistenceOptions & {
    readonly execution?: Pick<WorksExecution, "dispatch" | "runs">;
  } = {}
) {
  const persistence = await openLocalModulePersistence(root, options);
  let saves: SourceSaves = unrecordedSaves;
  if (options.execution) {
    const evidence = recordedSaves(options.execution, persistence);
    await evidence.recoverAll();
    saves = evidence;
  }
  const library = await openLocalModuleLibrary(root, {
    records: createModuleRecords(persistence, {
      catalog: emptyCapabilityCatalog(),
    }),
    saves,
  });
  return {
    close: () => persistence.close(),
    library,
    persistence,
    saves,
  };
}
