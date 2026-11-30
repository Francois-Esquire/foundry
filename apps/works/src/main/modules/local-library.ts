import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { blobFiles, JsonArtifactStore } from "@foundry/artifacts/node";
import {
  hasErrorCode,
  readJsonFile,
  writeFileAtomic,
} from "@foundry/lib/node/atomic-file";
import { admitModuleSource, isPortableRelativePath } from "@foundry/modules";
import { captureModuleWorkspaceSource } from "@foundry/modules/node";
import { z } from "zod";
import type { WorksAuthorization } from "~/main/authorization";
import {
  SourceEvidenceRequired,
  type SourceSaves,
} from "~/main/execution/source-evidence";
import { KeyedTurns } from "~/main/platform/turns";
import type { ModuleDetails, ModuleSourceRevision } from "~/shared/modules";
import {
  type ModulePersistence,
  openSqliteModulePersistence,
} from "./artifact-store";
import {
  type ModuleLibrary,
  type ModuleRecords,
  savingLibrary,
} from "./library";

const markerSchema = z.object({
  binding: z
    .object({
      artifactId: z.string(),
      contentId: z.string(),
      revision: z.number().int().positive(),
      updatedAt: z.iso.datetime(),
    })
    .nullable(),
  digest: z.string().length(64),
  layout: z.enum(["relocating", "source"]).optional(),
  paths: z.array(z.string()),
});
type Marker = z.infer<typeof markerSchema>;

const RELOCATING = ".relocating-source";

const DIRECTORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
export function moduleDirectory(id: string) {
  if (DIRECTORY_ID.test(id)) {
    return id;
  }
  return createHash("sha256").update(id).digest("hex").slice(0, 24);
}

export interface ModuleFolder {
  readonly artifact: string;
  readonly data: string;
  readonly root: string;
  readonly source: string;
}

export function moduleFolder(root: string, id: string): ModuleFolder {
  const folder = path.join(root, moduleDirectory(id));
  return {
    artifact: path.join(folder, "artifact"),
    data: path.join(folder, "data"),
    root: folder,
    source: path.join(folder, "source"),
  };
}

export interface LocalModulePersistenceOptions {
  readonly authority?: WorksAuthorization;
  readonly legacyUserData?: string;
  readonly maxFileBytes?: number;
}

export interface LocalModuleLibraryOptions {
  readonly records: ModuleRecords;
  readonly saves: SourceSaves;
}

function digest(source: Record<string, string>) {
  return createHash("sha256")
    .update(
      JSON.stringify(
        Object.keys(source)
          .sort()
          .map((file) => [file, source[file]])
      )
    )
    .digest("hex");
}

async function exists(file: string) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

async function importLegacyModuleDatabase(
  store: JsonArtifactStore,
  persistence: ModulePersistence,
  legacyDbPath: string
): Promise<void> {
  if ((await persistence.store.listModules({ limit: 1 })).items.length > 0) {
    return;
  }
  const legacyPersistence = await openSqliteModulePersistence(store, {
    databasePath: legacyDbPath,
  });
  try {
    const legacyModules = await legacyPersistence.store.listModules({
      limit: 1000,
    });
    const legacyManifests = await legacyPersistence.store.listManifests();
    const legacyInstallations = await legacyPersistence.store.listInstallations(
      { limit: 1000 }
    );
    if (
      legacyModules.items.length === 0 &&
      legacyManifests.length === 0 &&
      legacyInstallations.items.length === 0
    ) {
      return;
    }
    await persistence.store.commit({
      ...(legacyInstallations.items.length > 0
        ? { putInstallations: legacyInstallations.items }
        : {}),
      ...(legacyManifests.length > 0 ? { putManifests: legacyManifests } : {}),
      ...(legacyModules.items.length > 0
        ? { putModules: legacyModules.items }
        : {}),
    });
  } finally {
    legacyPersistence.close();
  }
}

export async function openLocalModulePersistence(
  root: string,
  options: LocalModulePersistenceOptions = {}
): Promise<ModulePersistence> {
  const { legacyUserData } = options;
  const privateRoot = path.join(root, ".library");
  await mkdir(privateRoot, { mode: 0o700, recursive: true });
  const artifactFile = path.join(privateRoot, "artifacts.json");
  let migratedLegacyDb: string | undefined;
  if (legacyUserData && !(await exists(artifactFile))) {
    const legacy = path.join(legacyUserData, "modules", "artifacts.json");
    if (await exists(legacy)) {
      await copyFile(legacy, artifactFile, constants.COPYFILE_EXCL);
      const legacyDb = path.join(legacyUserData, "modules", "modules.sqlite");
      if (await exists(legacyDb)) {
        migratedLegacyDb = legacyDb;
      }
    }
  }
  const databasePath = path.join(privateRoot, "modules.sqlite");
  if (
    options.authority === undefined &&
    migratedLegacyDb !== undefined &&
    !(await exists(databasePath))
  ) {
    await copyFile(migratedLegacyDb, databasePath, constants.COPYFILE_EXCL);
  }
  const store = new JsonArtifactStore({ path: artifactFile });
  const persistence = await openSqliteModulePersistence(store, {
    ...(options.authority === undefined
      ? { databasePath }
      : { authority: options.authority }),
    files: blobFiles(path.join(privateRoot, "blobs")),
    ...(options.maxFileBytes === undefined
      ? {}
      : { maxFileBytes: options.maxFileBytes }),
  });
  if (options.authority !== undefined && migratedLegacyDb !== undefined) {
    await importLegacyModuleDatabase(store, persistence, migratedLegacyDb);
  }
  return persistence;
}

export async function openLocalModuleLibrary(
  root: string,
  options: LocalModuleLibraryOptions
): Promise<ModuleLibrary> {
  const { records: core, saves } = options;
  const privateRoot = path.join(root, ".library");
  const turns = new KeyedTurns<string>(
    "Local module library operations cannot nest on the same module"
  );
  const staging = path.join(privateRoot, "staging");
  const markers = path.join(privateRoot, "workspaces");
  await mkdir(staging, { mode: 0o700, recursive: true });
  await mkdir(markers, { mode: 0o700, recursive: true });

  const markerFile = (id: string) =>
    path.join(markers, `${moduleDirectory(id)}.json`);
  async function readMarker(id: string): Promise<Marker | null> {
    const marker = await readJsonFile(markerFile(id));
    return marker === undefined ? null : markerSchema.parse(marker);
  }
  async function writeMarker(id: string, marker: Marker) {
    await writeFileAtomic(markerFile(id), JSON.stringify(marker), {
      mode: 0o600,
    });
  }
  async function record(details: ModuleDetails) {
    await writeMarker(details.id, {
      binding: details.binding,
      digest: digest(details.source),
      layout: "source",
      paths: Object.keys(details.source),
    });
  }
  async function relocate(id: string) {
    const marker = await readMarker(id);
    const folder = moduleFolder(root, id);
    if (
      marker === null ||
      marker.layout === "source" ||
      !(await exists(folder.root))
    ) {
      return;
    }
    const holding = path.join(folder.root, RELOCATING);
    if (marker.layout === undefined || (await exists(holding))) {
      await mkdir(holding, { mode: 0o700, recursive: true });
      if (marker.layout === undefined) {
        await writeMarker(id, { ...marker, layout: "relocating" });
      }
      for (const name of await readdir(folder.root)) {
        if (name !== RELOCATING) {
          await rename(path.join(folder.root, name), path.join(holding, name));
        }
      }
      await rename(holding, folder.source);
    }
    await writeMarker(id, { ...marker, layout: "source" });
  }
  async function refuseUnregistered(id: string) {
    if (
      (await readMarker(id)) === null &&
      (await occupied(moduleFolder(root, id)))
    ) {
      throw new Error(
        "An unregistered workspace occupies this module folder. Its files were preserved."
      );
    }
  }
  async function materialize(details: ModuleDetails) {
    if (!details.binding) {
      return;
    }
    const folder = moduleFolder(root, details.id);
    const destination = folder.source;
    const next = path.join(staging, randomUUID());
    const previous = path.join(staging, randomUUID());
    await mkdir(folder.root, { mode: 0o700, recursive: true });
    await mkdir(next, { mode: 0o700 });
    const marker = await readMarker(details.id);
    try {
      if (await exists(destination)) {
        await cp(destination, next, { dereference: false, recursive: true });
      }
      await writeWorkspaceSource(next, details.source, marker?.paths ?? []);
      const hadPrevious = await exists(destination);
      if (hadPrevious) {
        await rename(destination, previous);
      }
      try {
        await rename(next, destination);
      } catch (error) {
        if (hadPrevious) {
          await rename(previous, destination);
        }
        throw error;
      }
      await record(details);
      await rm(previous, { force: true, recursive: true });
    } finally {
      await rm(next, { force: true, recursive: true });
    }
  }
  async function synchronize(id: string): Promise<ModuleDetails | null> {
    const details = await core.details(id);
    if (!details?.binding) {
      return details;
    }
    await relocate(id);
    const folder = moduleFolder(root, id);
    const directory = folder.source;
    if (!(await exists(directory))) {
      await refuseUnregistered(id);
      await materialize(details);
      return details;
    }
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error("Module workspace must be a real directory");
    }
    const source = { ...(await captureModuleWorkspaceSource(directory)) };
    const currentDigest = digest(source);
    const artifactDigest = digest(details.source);
    if (currentDigest === artifactDigest) {
      await record(details);
      return details;
    }
    const marker = await readMarker(id);
    if (!marker) {
      throw new Error(
        "An unregistered workspace occupies this module folder. Its files were preserved."
      );
    }
    if (JSON.stringify(marker.binding) !== JSON.stringify(details.binding)) {
      if (currentDigest !== marker.digest) {
        throw new Error(
          "Module files and saved source both changed. Your local files were preserved; resolve the conflict before continuing."
        );
      }
      await materialize(details);
      return details;
    }
    return await saveDiskEdits(id, source, details.binding, details);
  }
  async function saveDiskEdits(
    id: string,
    source: Record<string, string>,
    binding: ModuleSourceRevision,
    details: ModuleDetails
  ): Promise<ModuleDetails> {
    admitModuleSource(source);
    try {
      await saves.admit(id);
    } catch (error) {
      if (!(error instanceof SourceEvidenceRequired)) {
        throw error;
      }
      return details;
    }
    await saves.run(
      { actor: "disk", kind: "source", moduleId: id },
      async (origin) => {
        const saved = await core.writeSource(id, source, binding, origin);
        return { saved, value: saved };
      }
    );
    const updated = await core.details(id);
    if (!updated) {
      throw new Error("Module disappeared while saving local source");
    }
    await record(updated);
    return updated;
  }
  const library: ModuleLibrary = {
    ...savingLibrary(core, saves, (id, operation) =>
      turns.run(id, async () => {
        await synchronize(id);
        const committed = await operation();
        await synchronize(id);
        return committed;
      })
    ),
    async create(name) {
      const module = await core.create(name);
      await turns.run(module.id, () => synchronize(module.id));
      return module;
    },
    details: (id) => turns.run(id, () => synchronize(id)),
    async importPackage(encoded) {
      const module = await core.importPackage(encoded);
      await turns.run(module.id, () => synchronize(module.id));
      return module;
    },
  };
  for (const module of await core.list()) {
    await library.details(module.id);
  }
  return library;
}

async function occupied(folder: ModuleFolder): Promise<boolean> {
  if (!(await exists(folder.root))) {
    return false;
  }
  const kept = new Set([
    path.basename(folder.artifact),
    path.basename(folder.data),
  ]);
  return (await readdir(folder.root)).some((name) => !kept.has(name));
}

async function assertWritableSource(root: string, file: string) {
  const segments = file.split("/");
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    if ((await exists(current)) && (await lstat(current)).isSymbolicLink()) {
      throw new Error(
        "Module source cannot be written through a symbolic link"
      );
    }
  }
}

async function writeWorkspaceSource(
  root: string,
  source: Record<string, string>,
  previousPaths: string[]
) {
  for (const file of previousPaths) {
    if (isPortableRelativePath(file) && !(file in source)) {
      await assertWritableSource(root, file);
      await rm(path.join(root, file), { force: true });
    }
  }
  for (const [file, content] of Object.entries(source)) {
    if (!isPortableRelativePath(file)) {
      throw new Error(`Invalid module source path: ${file}`);
    }
    await assertWritableSource(root, file);
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}
