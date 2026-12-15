import type {
  ArtifactId,
  ArtifactOperations,
  ArtifactResolved,
  ArtifactSubstrate,
  ContentId,
  FileInputs,
} from "@foundry/artifacts";

import { isUsableContent } from "@foundry/artifacts";
import type { DomainErrorOptions } from "@foundry/core/errors";
import { isStoragePath } from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import { decodeUtf8 } from "@foundry/lib/encoding";
import type { Revision } from "@foundry/lib/revision";
import type { Timestamp } from "@foundry/lib/time";
import { assertOwnsArtifactCommit } from "./artifact-commit";
import { isModuleBuildOutputPath } from "./build-audit";
import type { Module, ModuleId, ModuleVersion } from "./domain";
import { defineModule, defineModuleVersion, MODULE_MIME } from "./domain";
import { ModuleError, ModuleStoreConflictError } from "./errors";
import type { ModuleCapabilityCatalog } from "./gateway/types";
import {
  assertSemverTag,
  MODULE_MANIFEST_SOURCE_PATH,
  parseModuleManifestSourceText,
  validateModuleManifestBuild,
} from "./manifest";
import type { ModuleUnit } from "./modules";
import { unsupportedModuleRequirements } from "./preflight";
import { admitModuleSource } from "./source-admission";

const SOURCE_PREFIX = "source/";

export interface ModuleSourceBinding {
  readonly artifactId: ArtifactId;
  readonly contentId: ContentId;
  readonly revision: Revision;
  readonly updatedAt: Timestamp;
}

export interface ModuleProject {
  readonly artifactId: ArtifactId;
  readonly idempotent: boolean;
  readonly module: Module;
}

export interface ModuleBuildPublication {
  readonly catalog: Pick<ModuleCapabilityCatalog, "capabilities">;
  readonly expected: ModuleSourceBinding;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly moduleId: ModuleId;
  readonly outputs: Readonly<Record<string, Uint8Array>>;
  readonly source: Readonly<Record<string, string>>;
  readonly tag: string;
}

export interface ModuleProjects {
  create(input: {
    readonly id: ModuleId;
    readonly name: string;
    readonly source: Readonly<Record<string, string>>;
  }): Promise<ModuleProject>;
  publish(input: ModuleBuildPublication): Promise<{
    readonly binding: ModuleSourceBinding;
    readonly version: ModuleVersion;
  }>;
  saveWorkspaceSource(input: {
    readonly moduleId: ModuleId;
    readonly source: Readonly<Record<string, string>>;
    readonly expected: ModuleSourceBinding;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): Promise<ModuleSourceBinding>;
  workspaceSource(input: { readonly moduleId: ModuleId }): Promise<{
    readonly source: Readonly<Record<string, string>>;
    readonly binding: ModuleSourceBinding;
  }>;
}

function sameModuleSourceBinding(
  left: ModuleSourceBinding,
  right: ModuleSourceBinding
): boolean {
  return (
    left.artifactId === right.artifactId &&
    left.contentId === right.contentId &&
    left.revision === right.revision &&
    left.updatedAt === right.updatedAt
  );
}

export class ModuleProjectError extends ModuleError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("project_invalid", message, options);
  }
}

export function createModuleProjects(options: {
  readonly artifacts: ArtifactSubstrate;
  readonly store: ModuleUnit<"getModule" | "registerModule">;
}): ModuleProjects {
  const { artifacts, store } = options;

  async function registered(module: Module) {
    const artifact = await artifacts.get(module.artifactId);
    if (artifact === null) {
      throw new ModuleProjectError(
        `Module ${module.id} names Artifact ${module.artifactId}, which does not exist`
      );
    }
    if (artifact.status === "archived") {
      throw new ModuleProjectError(
        `Module ${module.id} names Artifact ${module.artifactId}, which is archived; unarchive the Artifact or delete the Module`
      );
    }
    return { artifactId: module.artifactId, idempotent: true, module };
  }

  async function reconciled(
    id: ModuleId,
    made: ArtifactResolved,
    error: unknown
  ) {
    const read = await store.getModule(id).then(
      (module) => ({ module, read: true }) as const,
      () => ({ read: false }) as const
    );
    if (!read.read) {
      throw error;
    }
    const current = read.module;
    if (current?.artifactId === made.id) {
      return { artifactId: made.id, idempotent: false, module: current };
    }
    await artifacts.archive(made.id).catch(() => undefined);
    throw error;
  }

  async function requireModule(moduleId: ModuleId) {
    const module = await store.getModule(moduleId);
    if (module === null) {
      throw new ModuleProjectError(`Module ${moduleId} is not registered`);
    }
    return module;
  }

  async function requireArtifact(
    module: Module,
    reader: Pick<ArtifactOperations, "get"> = artifacts
  ) {
    const artifact = await reader.get(module.artifactId);
    if (artifact?.type !== MODULE_MIME || !isUsableContent(artifact.content)) {
      throw new ModuleProjectError(
        `Module ${module.id} has no authored Content`
      );
    }
    return { artifact, content: artifact.content, module };
  }

  return Object.freeze({
    async create(input: Parameters<ModuleProjects["create"]>[0]) {
      const entries = admittedSourceFiles(input.source);
      validateManifest(input.source);
      await assertOwnsArtifactCommit(artifacts, "Module project create");
      const step: { made?: ArtifactResolved } = {};
      try {
        return await store.transaction(async (registry) => {
          const existing = await registry.getModule(input.id);
          if (existing !== null) {
            return await registered(existing);
          }
          const artifact = await artifacts.transaction((scoped) =>
            scoped.create({ entries, name: input.name, type: MODULE_MIME })
          );
          step.made = artifact;
          const module = await registry.registerModule({
            module: defineModule({ artifact, id: input.id }),
          });
          return { artifactId: artifact.id, idempotent: false, module };
        });
      } catch (error) {
        if (step.made === undefined) {
          throw error;
        }
        return await reconciled(input.id, step.made, error);
      }
    },
    async publish(input: ModuleBuildPublication) {
      assertSemverTag(input.tag);
      admittedSourceFiles(input.source);
      const files: Record<string, FileInputs[string]> = {};
      for (const [path, bytes] of Object.entries(input.outputs)) {
        if (!isModuleBuildOutputPath(path)) {
          throw new ModuleProjectError(
            "Build output is outside a package dist directory"
          );
        }
        files[`outputs/${path}`] = { bytes };
      }
      for (const [path, text] of Object.entries(input.source)) {
        files[SOURCE_PREFIX + path] = { bytes: text };
      }
      const manifest = validateModuleManifestBuild({
        capabilities: input.catalog.capabilities,
        manifest: parseModuleManifestSourceText(
          input.source[MODULE_MANIFEST_SOURCE_PATH] ?? ""
        ),
        paths: Object.keys(files),
      });
      const unsupported = unsupportedModuleRequirements({ manifest });
      if (unsupported.length > 0) {
        throw new ModuleProjectError(
          `This release cannot run on this host: ${unsupported.map((fact) => fact.detail).join("; ")}`
        );
      }
      const module = await requireModule(input.moduleId);
      return artifacts.transaction(async (scoped) => {
        const { artifact, content } = await requireArtifact(module, scoped);
        if (
          !sameModuleSourceBinding(bindingOf(artifact, content), input.expected)
        ) {
          throw new ModuleStoreConflictError(
            "Module source changed during the build; save and build again"
          );
        }
        const versions = await scoped.listContents(artifact.id, {
          state: "frozen",
          tagged: true,
        });
        if (versions.some((version) => version.tag === input.tag)) {
          throw new ModuleStoreConflictError(
            "This release version already exists; choose a new version"
          );
        }
        if (content.state === "frozen") {
          await scoped.revise({
            artifactId: artifact.id,
            contentId: content.id,
            expectedRevision: content.revision,
          });
        }
        const current = await scoped.get(artifact.id);
        const landed = await scoped.write({
          artifactId: artifact.id,
          changes: { put: files, replace: true },
          expectedContentId: current?.contentId,
          freeze: { tag: input.tag },
          metadata: { ...input.metadata },
        });
        return {
          binding: bindingOf(landed.artifact, landed),
          version: defineModuleVersion({
            artifact: landed.artifact,
            content: landed,
            manifest,
            module,
          }),
        };
      });
    },
    async saveWorkspaceSource({
      moduleId,
      source,
      expected,
      metadata,
    }: Parameters<ModuleProjects["saveWorkspaceSource"]>[0]) {
      const entries = admittedSourceFiles(source);
      const module = await requireModule(moduleId);
      return artifacts.transaction(async (scoped) => {
        const { artifact, content } = await requireArtifact(module, scoped);
        if (!sameModuleSourceBinding(bindingOf(artifact, content), expected)) {
          throw new ModuleStoreConflictError(
            "Module source changed since this workspace opened; reopen before saving"
          );
        }
        const changes = { put: entries, replace: true } as const;
        const saved =
          content.state === "frozen"
            ? await scoped.revise({
                artifactId: artifact.id,
                changes,
                contentId: content.id,
                expectedRevision: content.revision,
                metadata: { ...metadata, entry: null },
              })
            : await scoped.write({
                artifactId: artifact.id,
                changes,
                expectedContentId: content.id,
                expectedRevision: content.revision,
                metadata: { ...metadata, entry: null },
              });
        return {
          artifactId: artifact.id,
          contentId: saved.id,
          revision: saved.revision,
          updatedAt: saved.updatedAt,
        };
      });
    },
    async workspaceSource({
      moduleId,
    }: Parameters<ModuleProjects["workspaceSource"]>[0]) {
      const module = await requireModule(moduleId);
      const { artifact, content } = await requireArtifact(module);
      const source = new Map<string, string>();
      for (const [path, entry] of Object.entries(content.tree)) {
        if (!path.startsWith(SOURCE_PREFIX)) {
          continue;
        }
        if (entry.type === "directory") {
          continue;
        }
        if (entry.type !== "file") {
          throw new ModuleProjectError(
            `Module source ${path} is not a regular file`
          );
        }
        const file = await artifacts.readFile(content.id, path);
        if (file === null || (await sha256Hex(file.blob)) !== entry.digest) {
          throw new ModuleProjectError(
            `Module source ${path} failed byte verification`
          );
        }
        const text = decodeUtf8(file.blob);
        if (text === null) {
          throw new ModuleProjectError(`Module source ${path} is not UTF-8`);
        }
        source.set(path.slice(SOURCE_PREFIX.length), text);
      }
      const captured = Object.freeze(Object.fromEntries(source));
      sourceFiles(captured);
      return {
        binding: {
          artifactId: artifact.id,
          contentId: content.id,
          revision: content.revision,
          updatedAt: content.updatedAt,
        },
        source: captured,
      };
    },
  });
}

function bindingOf(
  artifact: { readonly id: ArtifactId },
  content: {
    readonly id: ContentId;
    readonly revision: Revision;
    readonly updatedAt: Timestamp;
  }
): ModuleSourceBinding {
  return {
    artifactId: artifact.id,
    contentId: content.id,
    revision: content.revision,
    updatedAt: content.updatedAt,
  };
}

function sourceFiles(source: Readonly<Record<string, string>>): FileInputs {
  const paths = Object.keys(source).sort();
  if (paths.length === 0) {
    throw new ModuleProjectError("Module workspace has no source");
  }
  for (const path of paths) {
    if (!isStoragePath(path)) {
      throw new ModuleProjectError(
        `Invalid Module source path ${JSON.stringify(path)}`
      );
    }
    if (paths.some((other) => other.startsWith(`${path}/`))) {
      throw new ModuleProjectError("Module source contains conflicting paths");
    }
  }
  const files: Record<string, FileInputs[string]> = {
    profile: {
      bytes: JSON.stringify({ harness: "module" }),
      mime: "application/json",
    },
  };
  for (const [path, bytes] of Object.entries(source)) {
    files[SOURCE_PREFIX + path] = { bytes };
  }
  return files;
}

function admittedSourceFiles(
  source: Readonly<Record<string, string>>
): FileInputs {
  const files = sourceFiles(source);
  admitModuleSource(source);
  return files;
}

function validateManifest(source: Readonly<Record<string, string>>): void {
  const manifest = source[MODULE_MANIFEST_SOURCE_PATH];
  if (
    !Object.hasOwn(source, MODULE_MANIFEST_SOURCE_PATH) ||
    manifest === undefined
  ) {
    throw new ModuleProjectError("Module source has no manifest");
  }
  try {
    parseModuleManifestSourceText(manifest);
  } catch (cause) {
    throw new ModuleProjectError("Module source manifest is invalid", {
      cause,
    });
  }
}
