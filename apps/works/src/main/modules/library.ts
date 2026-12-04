import { artifactIdSchema, contentIdSchema } from "@foundry/artifacts";
import { toIsoString, toTimestamp } from "@foundry/lib/time";
import {
  admitModuleSource,
  createModuleProjects,
  createModuleVersions,
  importModulePackage,
  MODULE_MANIFEST_SOURCE_PATH,
  type ModuleManifest,
  type ModuleSourceLimits,
  type ModuleVersion,
  moduleIdSchema,
  parseModuleManifestSourceText,
} from "@foundry/modules";
import type { ModuleCapabilityCatalog } from "@foundry/modules/gateway";
import type {
  SourceOrigin,
  SourceSaves,
} from "~/main/execution/source-evidence";
import type {
  ModuleDetails,
  ModuleSourceRevision,
  ModuleSummary,
} from "~/shared/modules";
import type {
  ModulePersistence,
  RegisteredModuleArtifact,
} from "./artifact-store";
import { moduleStarter } from "./starter";

const MANIFEST_PATH = `source/${MODULE_MANIFEST_SOURCE_PATH}`;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export async function readModuleManifest(
  persistence: Pick<ModulePersistence, "artifacts" | "modules">,
  id: string
): Promise<ModuleManifest | null> {
  const module = await persistence.modules.getModule(moduleIdSchema.parse(id));
  if (!module) {
    throw new Error("Module not found");
  }
  const content = (await persistence.artifacts.get(module.artifactId))?.content;
  if (
    !(content && "tree" in content) ||
    content.tree[MANIFEST_PATH]?.type !== "file"
  ) {
    return null;
  }
  const file = await persistence.artifacts.readFile(content.id, MANIFEST_PATH);
  return file === null
    ? null
    : parseModuleManifestSourceText(utf8.decode(file.blob));
}

export interface ModuleLibrary {
  create(name: string): Promise<ModuleSummary>;
  details(id: string): Promise<ModuleDetails | null>;
  importPackage(encoded: string): Promise<ModuleSummary>;
  latestRelease(id: string): Promise<ModuleVersion | null>;
  list(): Promise<ModuleSummary[]>;
  manifest(id: string): Promise<ModuleManifest | null>;
  publish(
    id: string,
    expected: ModuleSourceRevision,
    release: BuiltRelease
  ): Promise<PublishedRelease>;
  release(id: string, contentId: string): Promise<ModuleVersion | null>;
  saveSource(
    id: string,
    source: Record<string, string>,
    expected: ModuleSourceRevision
  ): Promise<ModuleSourceRevision>;
}

interface BuiltRelease {
  readonly builtBy: string;
  readonly outputs: Record<string, Uint8Array>;
  readonly source: Record<string, string>;
  readonly tag: string;
}

interface PublishedRelease {
  readonly binding: ModuleSourceRevision;
  readonly version: ModuleVersion;
}

export interface ModuleRecords
  extends Omit<ModuleLibrary, "publish" | "saveSource"> {
  writeRelease(
    id: string,
    expected: ModuleSourceRevision,
    release: Omit<BuiltRelease, "builtBy">,
    origin: SourceOrigin
  ): Promise<PublishedRelease>;
  writeSource(
    id: string,
    source: Record<string, string>,
    expected: ModuleSourceRevision,
    origin: SourceOrigin
  ): Promise<ModuleSourceRevision>;
}

export type SavePlacement = <T>(
  moduleId: string,
  operation: () => Promise<T>
) => Promise<T>;

export function savingLibrary(
  records: ModuleRecords,
  saves: SourceSaves,
  place: SavePlacement
): ModuleLibrary {
  const { writeRelease, writeSource, ...reads } = records;
  return {
    ...reads,
    publish: (id, expected, { builtBy, ...release }) =>
      place(id, () =>
        saves.run(
          { actor: "build", builtBy, kind: "release", moduleId: id },
          async (origin, committed) => {
            await saves.admit(id);
            const published = await writeRelease(id, expected, release, origin);
            const { artifactId, contentId, tag } = published.version;
            const saved = {
              artifactId,
              contentId,
              tag,
              updatedAt: published.binding.updatedAt,
            };
            committed(saved);
            return { saved, value: published };
          }
        )
      ),
    saveSource: (id, source, expected) =>
      place(id, () =>
        saves.run(
          { actor: "user", kind: "source", moduleId: id },
          async (origin, committed) => {
            await saves.admit(id);
            const binding = await writeSource(id, source, expected, origin);
            committed(binding);
            return { saved: binding, value: binding };
          }
        )
      ),
  };
}

export interface ModuleRecordsOptions {
  readonly catalog: ModuleCapabilityCatalog;
  readonly sourceLimits?: (id: string) => Promise<ModuleSourceLimits>;
}

export function createModuleRecords(
  persistence: ModulePersistence,
  options: ModuleRecordsOptions
): ModuleRecords {
  const { artifacts, modules, registeredArtifact, registeredArtifacts } =
    persistence;
  const { catalog } = options;
  const projects = createModuleProjects({ artifacts, store: modules });
  const versions = createModuleVersions({ artifacts, store: modules });
  function summary({
    artifact,
    moduleId,
  }: RegisteredModuleArtifact): ModuleSummary {
    return {
      artifactId: artifact.id,
      id: moduleId,
      name: artifact.name,
      updatedAt: toIsoString(artifact.content?.updatedAt ?? artifact.updatedAt),
    };
  }
  async function requireSummary(id: string): Promise<ModuleSummary> {
    const found = await registeredArtifact(id);
    if (!found) {
      throw new Error("Module registration was not saved");
    }
    return summary(found);
  }
  async function releases(id: string) {
    const module = await modules.getModule(moduleIdSchema.parse(id));
    if (!module) {
      return [];
    }
    const contents = await artifacts.listContents(module.artifactId, {
      state: "frozen",
      tagged: true,
    });
    const sorted = contents.toSorted((a, b) => b.updatedAt - a.updatedAt);
    const released = await Promise.all(
      sorted.map((content) =>
        versions.get({ contentId: content.id, moduleId: module.id })
      )
    );
    return released.flatMap((version) =>
      version
        ? [
            {
              contentId: version.contentId,
              tag: version.tag,
              views: Object.entries(version.manifest.views).map(
                ([viewId, view]) => ({ id: viewId, ...view })
              ),
            },
          ]
        : []
    );
  }
  return {
    async create(name) {
      const id = moduleIdSchema.parse(crypto.randomUUID());
      await projects.create({
        id,
        name,
        source: await moduleStarter(id, name),
      });
      return requireSummary(id);
    },
    async details(id) {
      const module = await modules.getModule(moduleIdSchema.parse(id));
      if (!module) {
        return null;
      }
      const record = await requireSummary(id);
      const artifact = await artifacts.get(module.artifactId);
      const tree =
        artifact?.content && "tree" in artifact.content
          ? artifact.content.tree
          : {};
      if (!Object.keys(tree).some((path) => path.startsWith("source/"))) {
        return {
          ...record,
          binding: null,
          releases: await releases(id),
          source: {},
        };
      }
      const workspace = await projects.workspaceSource({ moduleId: module.id });
      return {
        ...record,
        binding: serializeBinding(workspace.binding),
        releases: await releases(id),
        source: { ...workspace.source },
      };
    },
    async importPackage(encoded) {
      const version = await importModulePackage({
        artifacts,
        encoded,
        modules,
      });
      return requireSummary(version.moduleId);
    },
    async latestRelease(id) {
      const module = await modules.getModule(moduleIdSchema.parse(id));
      if (!module) {
        return null;
      }
      const contents = await artifacts.listContents(module.artifactId, {
        state: "frozen",
        tagged: true,
      });
      const sorted = contents.toSorted((a, b) => b.updatedAt - a.updatedAt);
      for (const content of sorted) {
        const version = await versions.get({
          contentId: content.id,
          moduleId: module.id,
        });
        if (version !== null) {
          return version;
        }
      }
      return null;
    },
    async list() {
      return (await registeredArtifacts()).map(summary);
    },
    manifest(id) {
      return readModuleManifest(persistence, id);
    },
    release(id, contentId) {
      return versions.get({
        contentId: contentIdSchema.parse(contentId),
        moduleId: moduleIdSchema.parse(id),
      });
    },
    async writeRelease(id, expected, release, origin) {
      admitModuleSource(release.source, await options.sourceLimits?.(id));
      const published = await projects.publish({
        ...release,
        catalog,
        expected: parseBinding(expected),
        metadata: { origin },
        moduleId: moduleIdSchema.parse(id),
      });
      return {
        binding: serializeBinding(published.binding),
        version: published.version,
      };
    },
    async writeSource(id, source, expected, origin) {
      admitModuleSource(source, await options.sourceLimits?.(id));
      parseModuleManifestSourceText(source["foundry.module.json"] ?? "");
      const binding = await projects.saveWorkspaceSource({
        expected: parseBinding(expected),
        metadata: { origin },
        moduleId: moduleIdSchema.parse(id),
        source,
      });
      return serializeBinding(binding);
    },
  };
}

function parseBinding(binding: ModuleSourceRevision) {
  return {
    artifactId: artifactIdSchema.parse(binding.artifactId),
    contentId: contentIdSchema.parse(binding.contentId),
    revision: binding.revision,
    updatedAt: toTimestamp(binding.updatedAt),
  };
}

function serializeBinding(binding: {
  artifactId: string;
  contentId: string;
  revision: number;
  updatedAt: number;
}): ModuleSourceRevision {
  return { ...binding, updatedAt: toIsoString(binding.updatedAt) };
}
