import {
  Artifacts,
  artifactIdSchema,
  type Content,
  digestTree,
  type FileInputs,
} from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import type { StorageNode } from "@foundry/core/storage";
import { digestJson } from "@foundry/lib/digest";
import {
  applyModuleSourceChanges,
  createModuleManagement,
  createModuleProjects,
  createModuleVersions,
  defineModule,
  importModulePackage,
  isStrictModuleManifest,
  MODULE_CONTENT_MANIFEST_PATH,
  MODULE_MIME,
  MODULE_SETTING_HOST_POLICY,
  MODULE_SOURCE_LIMITS,
  ModuleStoreConflictError,
  Modules,
  type ModuleUnit,
  moduleIdSchema,
  moduleSettingRequests,
  moduleSourceAdmissionProblem,
  moduleSourceChanges,
  parseModuleManifest,
  pruneRetainedManifests,
  requireModuleSettings,
  resolveModuleSettings,
} from "@foundry/modules";
import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityRegistration,
} from "@foundry/modules/gateway";
import { MemoryModuleStore } from "@foundry/modules/store/memory";
import { SqliteModuleStore } from "@foundry/modules/store/sqlite";
import { containerSpecSchema } from "@foundry/sandbox";
import { describe, expect, it } from "vitest";
import { failingArtifacts } from "../helpers/failing-artifacts";
import {
  PROGRAM_FILES,
  STRICT_MANIFEST,
  VALID_MANIFEST,
} from "../helpers/module-fixture";
import { faultySourceRegistry } from "../helpers/source-faulty-registry";
import {
  addBlob,
  alteredPackage,
  embeddingManifest,
  overridingArtifacts,
  packagedFixture,
} from "../helpers/source-fixtures";
import { libsqlDatabases } from "../helpers/sqlite";

describe("source", () => {
  const fileDatabases = libsqlDatabases("file");
  const id = moduleIdSchema.parse("notes");
  const source = {
    "bun.lock": "captured lock",
    "foundry.module.json": JSON.stringify(VALID_MANIFEST),
    "src/index.ts": "export {};",
  };

  async function project() {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const store = new Modules();
    const projects = createModuleProjects({ artifacts, store });
    const created = await projects.create({ id, name: "Notes", source });
    return { artifacts, created, projects, store };
  }

  function importInto(artifacts: Artifacts, encoded: string) {
    return importModulePackage({ artifacts, encoded, modules: new Modules() });
  }

  async function firstFile(encoded: string): Promise<StorageNode> {
    const envelope = JSON.parse(encoded) as {
      content: { tree: Record<string, StorageNode> };
    };
    const file = Object.values(envelope.content.tree).find(
      (node) => node.type === "file"
    );
    if (file === undefined) {
      throw new Error("Package has no file");
    }
    return Promise.resolve(file);
  }

  async function releases(
    entries: FileInputs = embeddingManifest(VALID_MANIFEST)
  ) {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const artifact = await artifacts.create({
      entries,
      freeze: { tag: "1.0.0" },
      id: artifactIdSchema.parse("artifact-1"),
      name: "Module",
      type: MODULE_MIME,
    });
    if (!artifact.content) {
      throw new Error("Fixture requires Content");
    }
    const module = defineModule({
      artifact,
      id: moduleIdSchema.parse("module-1"),
    });
    const store = new Modules();
    await store.registerModule({ module });
    let latest: Content = artifact.content;
    const release = async (tag: string, next: FileInputs) => {
      const successor = await artifacts.revise({
        artifactId: artifact.id,
        changes: { put: next, replace: true },
        contentId: latest.id,
        expectedRevision: latest.revision,
      });
      latest = await artifacts.freeze(successor.id, { tag });
      return latest;
    };
    return {
      artifacts,
      content: artifact.content,
      module,
      release,
      store,
      versions: createModuleVersions({ artifacts, store }),
    };
  }

  it("treats a source path named __proto__ as an ordinary file", () => {
    const files = (entries: [string, string][]) => Object.fromEntries(entries);
    const before = files([["__proto__", "old"]]);
    const after = files([["__proto__", "new"]]);
    const edited = moduleSourceChanges(before, after);
    const added = moduleSourceChanges({}, after);
    const removed = moduleSourceChanges(before, {});
    expect(Object.entries(edited)).toEqual([["__proto__", "new"]]);
    expect(Object.entries(added)).toEqual([["__proto__", "new"]]);
    expect(Object.entries(removed)).toEqual([["__proto__", null]]);
    for (const changes of [edited, added, removed]) {
      expect(Object.getPrototypeOf(changes)).toBe(Object.prototype);
    }
    expect(Object.entries(applyModuleSourceChanges(before, edited))).toEqual([
      ["__proto__", "new"],
    ]);
    expect(Object.entries(applyModuleSourceChanges({}, added))).toEqual([
      ["__proto__", "new"],
    ]);
    const emptied = applyModuleSourceChanges(before, removed);
    expect(Object.entries(emptied)).toEqual([]);
    expect(Object.getPrototypeOf(emptied)).toBe(Object.prototype);
  });

  it("counts file length in UTF-16 code units and the total in UTF-8 bytes", () => {
    const limits = {
      maxBytes: 12,
      maxFileCodeUnits: 6,
      maxFiles: 3,
      maxPathCharacters: 8,
    };
    const emoji = "😀";
    expect(moduleSourceAdmissionProblem({ a: emoji.repeat(3) }, limits)).toBe(
      null
    );
    expect(
      moduleSourceAdmissionProblem({ a: emoji.repeat(4) }, limits)
    ).toContain("UTF-16 code units");
    expect(
      moduleSourceAdmissionProblem(
        { a: emoji.repeat(2), b: emoji.repeat(2) },
        limits
      )
    ).toContain("UTF-8 bytes");
    expect(
      moduleSourceAdmissionProblem({ a: "abcdef", b: "abcdef" }, limits)
    ).toBe(null);
  });

  it("keeps the host source ceilings when given limits above them", () => {
    const above = { ...MODULE_SOURCE_LIMITS, maxPathCharacters: 10_000 };
    const longPath = "a".repeat(MODULE_SOURCE_LIMITS.maxPathCharacters + 1);
    expect(moduleSourceAdmissionProblem({ [longPath]: "" }, above)).toContain(
      `longer than ${MODULE_SOURCE_LIMITS.maxPathCharacters} characters`
    );
    expect(MODULE_SOURCE_LIMITS).toEqual({
      maxBytes: 16_777_216,
      maxFileCodeUnits: 4_194_304,
      maxFiles: 2048,
      maxPathCharacters: 512,
    });
  });

  it("imports a file-only format 2 package by adding its parent directories", async () => {
    const packaged = await packagedFixture();
    const encoded = await alteredPackage(packaged.encoded, (envelope) => {
      envelope.format = "foundry.module/2";
      envelope.content.tree = Object.fromEntries(
        Object.entries(envelope.content.tree).filter(
          ([, node]) => node.type === "file"
        )
      );
    });
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    const version = await importInto(target, encoded);
    expect((await target.getContent(version.contentId))?.digest).toBe(
      packaged.content.digest
    );
  });

  it("adds every missing parent of a format 2 tree once, including those above a listed directory", async () => {
    const packaged = await packagedFixture();
    const file = await firstFile(packaged.encoded);
    const added = {
      "outputs/a/b": { type: "directory" },
      "outputs/a/b/c/d": file,
      "outputs/a/b/c/e": file,
      "outputs/x/y/z": file,
    } as const;
    const expected: Record<string, StorageNode> = {
      ...packaged.content.tree,
      ...added,
      "outputs/a": { type: "directory" },
      "outputs/a/b/c": { type: "directory" },
      "outputs/x": { type: "directory" },
      "outputs/x/y": { type: "directory" },
    };
    const encoded = await alteredPackage(packaged.encoded, async (envelope) => {
      envelope.format = "foundry.module/2";
      envelope.content.tree = {
        ...Object.fromEntries(
          Object.entries(envelope.content.tree).filter(
            ([, node]) => node.type === "file"
          )
        ),
        ...added,
      };
      envelope.content.digest = await digestTree(expected);
    });
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    const version = await importInto(target, encoded);
    expect(
      Object.keys(
        (await target.getContent(version.contentId))?.tree ?? {}
      ).sort()
    ).toEqual(Object.keys(expected).sort());
  });

  it("rejects a format 2 tree whose implied directories pass the entry limit, before persisting", async () => {
    const packaged = await packagedFixture();
    const file = await firstFile(packaged.encoded);
    const encoded = await alteredPackage(packaged.encoded, (envelope) => {
      const implied: Record<string, StorageNode> = {};
      for (let branch = 0; branch < 100; branch += 1) {
        const segments = Array.from(
          { length: 50 },
          (_, depth) => `b${branch}d${depth}`
        );
        implied[`${segments.join("/")}/file`] = file;
      }
      envelope.format = "foundry.module/2";
      envelope.content.tree = implied;
    });
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    await expect(importInto(target, encoded)).rejects.toThrow("entry limit");
    expect(await target.get(packaged.artifact.id)).toBe(null);
  });

  it("rejects a format 2 tree path too long to check out, before expanding it", async () => {
    const packaged = await packagedFixture();
    const file = await firstFile(packaged.encoded);
    const encoded = await alteredPackage(packaged.encoded, (envelope) => {
      envelope.format = "foundry.module/2";
      envelope.content.tree = { [`${"a/".repeat(4096)}file`]: file };
    });
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    await expect(importInto(target, encoded)).rejects.toThrow(
      "tree path exceeds 1024 characters"
    );
    expect(await target.get(packaged.artifact.id)).toBe(null);
  });

  it("rejects paths sharing one blob whose combined size passes the budget, before persisting", async () => {
    const packaged = await packagedFixture();
    const encoded = await alteredPackage(
      packaged.encoded,
      async (envelope) => {
        const bytes = new Uint8Array(1024 * 1024).fill(7);
        const digest = await addBlob(envelope, bytes);
        envelope.content.tree["outputs/copies"] = { type: "directory" };
        for (let copy = 0; copy < 40; copy += 1) {
          envelope.content.tree[`outputs/copies/${copy}.bin`] = {
            bytes: bytes.byteLength,
            digest,
            mime: null,
            type: "file",
          };
        }
      },
      { redigest: true }
    );
    expect(encoded.length).toBeLessThan(4 * 1024 * 1024);
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    await expect(importInto(target, encoded)).rejects.toThrow(
      "exceed 32 MiB in total"
    );
    expect(await target.get(packaged.artifact.id)).toBe(null);
  });

  it("rejects the previous foundry.module/1 package format", async () => {
    await expect(
      importInto(
        new Artifacts({ store: new MemoryArtifactStore() }),
        JSON.stringify({ format: "foundry.module/1" })
      )
    ).rejects.toThrow("Unsupported Module Package format");
  });

  it("preserves source links and empty output directories on import", async () => {
    const packaged = await packagedFixture();
    let landed: Record<string, StorageNode> = {};
    const encoded = await alteredPackage(
      packaged.encoded,
      (envelope) => {
        envelope.content.tree = {
          ...envelope.content.tree,
          "outputs/empty": { type: "directory" },
          source: { type: "directory" },
          "source/program": {
            target: "../outputs/program/server.js",
            type: "symlink",
          },
        };
        ({ tree: landed } = envelope.content);
      },
      { redigest: true }
    );
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    const version = await importInto(target, encoded);
    expect(await target.getContent(version.contentId)).toMatchObject({
      tree: landed,
    });
  });

  it.each([
    ["legacy foundry.module/1", VALID_MANIFEST],
    ["strict foundry.module-manifest/1", STRICT_MANIFEST],
  ] as const)(
    "round-trips a %s version whose source embeds it reordered and reindented",
    async (_name, manifest) => {
      const reordered = Object.fromEntries(Object.entries(manifest).reverse());
      const packaged = await packagedFixture({
        files: {
          ...PROGRAM_FILES,
          [MODULE_CONTENT_MANIFEST_PATH]: {
            bytes: JSON.stringify(reordered, null, 4),
            mime: "application/json",
          },
        },
        manifest,
      });
      const target = new Artifacts({ store: new MemoryArtifactStore() });
      const registry = new Modules();
      const imported = await importModulePackage({
        artifacts: target,
        encoded: packaged.encoded,
        modules: registry,
      });
      expect(imported.manifest).toEqual(packaged.version.manifest);
      expect(imported.manifest.format).toBe(manifest.format);
      expect(await registry.listRetainedManifests()).toEqual([]);
      expect(
        await createModuleVersions({ artifacts: target, store: registry }).get({
          contentId: imported.contentId,
          moduleId: packaged.module.id,
        })
      ).toEqual(imported);
    }
  );

  it("succeeds when a project's registration committed but the acknowledgment was lost", async () => {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const registry = new Modules();
    const store = {
      ...faultySourceRegistry(registry, () => ({})),
      async transaction<T>(
        work: Parameters<Modules["transaction"]>[0]
      ): Promise<T> {
        await registry.transaction(work);
        throw new Error("acknowledgment lost after the commit");
      },
    } as ModuleUnit<"getModule" | "registerModule">;
    const created = await createModuleProjects({ artifacts, store }).create({
      id,
      name: "Notes",
      source,
    });
    expect(created.idempotent).toBe(false);
    expect(await registry.getModule(id)).toEqual(created.module);
    expect((await artifacts.get(created.artifactId))?.status).not.toBe(
      "archived"
    );
    expect(
      await createModuleProjects({ artifacts, store: registry }).create({
        id,
        name: "Notes",
        source,
      })
    ).toEqual({ ...created, idempotent: true });
  });

  it("archives nothing, and keeps the original error, when the reconciling read fails", async () => {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const unreadable: { on: boolean } = { on: false };
    const store = faultySourceRegistry(new Modules(), (commands) => ({
      getModule: (moduleId) =>
        unreadable.on
          ? Promise.reject(new Error("registry unreadable"))
          : commands.getModule(moduleId),
      registerModule: () => {
        unreadable.on = true;
        return Promise.reject(new Error("registration failed"));
      },
    }));
    await expect(
      createModuleProjects({ artifacts, store }).create({
        id,
        name: "Notes",
        source,
      })
    ).rejects.toThrow("registration failed");
    const [made] = (await artifacts.list({ includeArchived: true })).items;
    expect(made?.status).not.toBe("archived");
  });

  it("refuses to return as idempotent a Module whose Artifact is archived or missing", async () => {
    const { artifacts, created, projects } = await project();
    await artifacts.archive(created.artifactId);
    await expect(
      projects.create({ id, name: "Notes", source })
    ).rejects.toThrow(
      `Module ${id} names Artifact ${created.artifactId}, which is archived`
    );

    const store = new Modules();
    await store.registerModule({
      module: { artifactId: artifactIdSchema.parse("gone"), id },
    });
    await expect(
      createModuleProjects({
        artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
        store,
      }).create({ id, name: "Notes", source })
    ).rejects.toThrow(`Module ${id} names Artifact gone, which does not exist`);
  });

  it("refuses corrupted or non-UTF-8 source rather than returning altered bytes", async () => {
    const { artifacts, projects, store } = await project();
    const tampered = overridingArtifacts(artifacts, {
      readFile: async (contentId, filePath) => {
        const file = await artifacts.readFile(contentId, filePath);
        return file === null
          ? null
          : { ...file, blob: new TextEncoder().encode("tampered") };
      },
    });
    await expect(
      createModuleProjects({ artifacts: tampered, store }).workspaceSource({
        moduleId: id,
      })
    ).rejects.toThrow("byte verification");
    const opened = await projects.workspaceSource({ moduleId: id });
    await artifacts.write({
      artifactId: opened.binding.artifactId,
      changes: {
        put: { "source/src/index.ts": { bytes: new Uint8Array([0xff]) } },
      },
      expectedContentId: opened.binding.contentId,
    });
    await expect(projects.workspaceSource({ moduleId: id })).rejects.toThrow(
      "UTF-8"
    );
  });

  it("revises frozen source without changing the released bytes and discards stale outputs", async () => {
    const { artifacts, created, projects } = await project();
    const content = (await artifacts.get(created.artifactId))?.content;
    if (!content) {
      throw new Error("Expected source Content");
    }
    const built = await artifacts.write({
      artifactId: created.artifactId,
      changes: { put: { "outputs/program/server.js": { bytes: "release" } } },
      expectedContentId: content.id,
      freeze: { tag: "1.0.0" },
      metadata: { entry: "outputs/program/server.js" },
    });
    const opened = await projects.workspaceSource({ moduleId: id });
    const saved = await projects.saveWorkspaceSource({
      expected: opened.binding,
      moduleId: id,
      source: { ...source, "src/index.ts": "next" },
    });
    expect(saved.contentId).not.toBe(built.id);
    expect((await artifacts.getContent(built.id))?.state).toBe("frozen");
    expect(
      new TextDecoder().decode(
        (await artifacts.readFile(built.id, "outputs/program/server.js"))?.blob
      )
    ).toBe("release");
    const next = await artifacts.getContent(saved.contentId);
    expect(next?.tree["outputs/program/server.js"]).toBe(undefined);
    expect(next?.metadata.entry).toBe(undefined);
    await expect(
      projects.saveWorkspaceSource({
        expected: opened.binding,
        moduleId: id,
        source,
      })
    ).rejects.toBeInstanceOf(ModuleStoreConflictError);
  });

  it("serializes concurrent creation of one identity", async () => {
    const { artifacts, store } = await project();
    const projects = createModuleProjects({ artifacts, store });
    const other = moduleIdSchema.parse("other");
    const created = await Promise.all([
      projects.create({ id: other, name: "Other", source }),
      projects.create({ id: other, name: "Other", source }),
    ]);
    expect(created.map((made) => made.idempotent).sort()).toEqual([
      false,
      true,
    ]);
    expect(created[0].artifactId).toBe(created[1].artifactId);
    expect((await artifacts.list()).items).toHaveLength(2);
  });

  it("never deadlocks when create runs concurrently with saveWorkspaceSource or publish", async () => {
    const { artifacts, store } = await project();
    const delay = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
    const within = <T>(promise: Promise<T>, ms = 1000): Promise<T> =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`deadlocked after ${ms}ms`)), ms)
        ),
      ]);
    let onStoreTx: (() => void) | undefined;
    const baseStore = faultySourceRegistry(store, () => ({}));
    const delayedStore: ModuleUnit<"getModule" | "registerModule"> = {
      ...baseStore,
      transaction<T>(
        work: (
          registry: Pick<Modules, "getModule" | "registerModule">,
          effects: Parameters<Parameters<Modules["transaction"]>[0]>[1]
        ) => Promise<T>
      ): Promise<T> {
        return store.transaction(async (inner, effects) => {
          onStoreTx?.();
          await delay(15);
          return work(inner, effects);
        });
      },
    };
    const projects = createModuleProjects({ artifacts, store: delayedStore });

    const opened = await projects.workspaceSource({ moduleId: id });
    const buildableSource = {
      ...source,
      "foundry.module.json": JSON.stringify({
        ...VALID_MANIFEST,
        program: { entry: "outputs/packages/server/dist/index.js" },
      }),
      "src/index.ts": "export const saved = true;",
    };
    const enteredSave = Promise.withResolvers<void>();
    onStoreTx = () => {
      onStoreTx = undefined;
      enteredSave.resolve();
    };
    const creatingForSave = projects.create({
      id: moduleIdSchema.parse("concurrent-save"),
      name: "Concurrent Save",
      source,
    });
    await enteredSave.promise;
    const saving = projects.saveWorkspaceSource({
      expected: opened.binding,
      moduleId: id,
      source: buildableSource,
    });
    const [createdSave, savedBinding] = await within(
      Promise.all([creatingForSave, saving])
    );
    expect(createdSave.idempotent, "create during save").toBe(false);
    expect(savedBinding.contentId, "save landed").toBe(
      opened.binding.contentId
    );

    const catalog = createModuleCapabilityCatalog({
      generation: 1,
      registrations: [] as readonly ModuleCapabilityRegistration[],
    });
    const enteredPublish = Promise.withResolvers<void>();
    onStoreTx = () => {
      onStoreTx = undefined;
      enteredPublish.resolve();
    };
    const creatingForPublish = projects.create({
      id: moduleIdSchema.parse("concurrent-publish"),
      name: "Concurrent Publish",
      source,
    });
    await enteredPublish.promise;
    const publishing = projects.publish({
      catalog,
      expected: savedBinding,
      moduleId: id,
      outputs: { "packages/server/dist/index.js": new Uint8Array([1]) },
      source: buildableSource,
      tag: "1.0.0",
    });
    const [createdPublish, published] = await within(
      Promise.all([creatingForPublish, publishing])
    );
    expect(createdPublish.idempotent, "create during publish").toBe(false);
    expect(published.version.tag, "publish landed").toBe("1.0.0");
  });

  it("persists incomplete or manifest-less edits in place without cutting a version", async () => {
    const { artifacts, created, projects } = await project();
    const opened = await projects.workspaceSource({ moduleId: id });
    const withoutManifest = { "src/index.ts": "draft" };
    await projects.saveWorkspaceSource({
      expected: opened.binding,
      moduleId: id,
      source: withoutManifest,
    });
    expect((await projects.workspaceSource({ moduleId: id })).source).toEqual(
      withoutManifest
    );
    expect(await artifacts.listContents(created.artifactId)).toHaveLength(1);
  });

  it("resolves the pinned Content, not the Artifact's active one", async () => {
    const { content, module, release, versions } = await releases();
    await release(
      "2.0.0",
      embeddingManifest({
        ...VALID_MANIFEST,
        views: { next: { path: "/next" } },
      })
    );
    const pinned = await versions.get({
      contentId: content.id,
      moduleId: module.id,
    });
    expect(pinned?.tag).toBe("1.0.0");
    expect(pinned?.manifest.views).toEqual({});
  });

  it("lets a retained manifest outrank the embedded source without touching the Content", async () => {
    const { artifacts, content, module, store, versions } = await releases();
    const retained = parseModuleManifest({
      ...VALID_MANIFEST,
      views: { retained: { path: "/retained" } },
    });
    await store.retainManifest({
      contentId: content.id,
      manifest: retained,
      module,
    });
    expect(
      (await versions.get({ contentId: content.id, moduleId: module.id }))
        ?.manifest
    ).toEqual(retained);
    expect((await artifacts.getContent(content.id))?.digest).toBe(
      content.digest
    );
  });

  it("prunes only retained manifests their Content reproduces, keeping output-only ones", async () => {
    const { artifacts, content, module, release, store } = await releases();
    const outputOnly = await release("1.1.0", PROGRAM_FILES);
    const equal = parseModuleManifest(VALID_MANIFEST);
    await store.retainManifest({
      contentId: content.id,
      manifest: equal,
      module,
    });
    await store.retainManifest({
      contentId: outputOnly.id,
      manifest: equal,
      module,
    });
    await pruneRetainedManifests({ artifacts, store });
    expect(
      (await store.listRetainedManifests()).map(({ contentId }) => contentId)
    ).toEqual([outputOnly.id]);
  });

  it("caps a Manifest setting default at the host ceiling and keeps authoring concurrency at one", () => {
    const strict = (declared: object) =>
      moduleSettingRequests(
        parseModuleManifest({ ...STRICT_MANIFEST, settings: declared })
      );
    expect(
      requireModuleSettings({
        requests: strict({ "queues.workflows.concurrency": { default: 64 } }),
      })["queues.workflows.concurrency"]
    ).toBe(4);
    expect(
      MODULE_SETTING_HOST_POLICY["queues.authoring.concurrency"].ceiling
    ).toBe(1);
    expect(
      requireModuleSettings({
        requests: strict({ "queues.authoring.concurrency": { default: 3 } }),
      })["queues.authoring.concurrency"]
    ).toBe(1);
    expect(
      resolveModuleSettings({
        requests: strict({ "queues.authoring.concurrency": { minimum: 2 } }),
      }).ok
    ).toBe(false);
  });

  it("asks for network in the sandbox destination allowlist's own shape", () => {
    const manifest = parseModuleManifest(STRICT_MANIFEST);
    const destinations =
      (isStrictModuleManifest(manifest) && manifest.network?.destinations) ||
      [];
    expect(
      containerSpecSchema.parse({
        network: { destinations, mode: "allowlist" },
      }).network
    ).toEqual({ destinations, mode: "allowlist" });
  });

  it("digests editor MIME types independent of their declared order", async () => {
    const reordered = parseModuleManifest({
      ...STRICT_MANIFEST,
      editors: [
        {
          ...STRICT_MANIFEST.editors[0],
          mimeTypes: ["text/markdown", "text/plain"],
        },
      ],
    });
    expect(
      isStrictModuleManifest(reordered) && reordered.editors?.[0]?.mimeTypes
    ).toEqual(["text/markdown", "text/plain"]);
    expect(await digestJson(reordered)).toBe(
      await digestJson(parseModuleManifest(STRICT_MANIFEST))
    );
  });

  it.each([
    ["MemoryModuleStore", () => Promise.resolve(new MemoryModuleStore())],
    [
      "SqliteModuleStore on a file",
      async () =>
        new SqliteModuleStore({
          database: await fileDatabases.open(),
          scope: "s",
        }),
    ],
  ] as const)(
    "completes a Module delete on a retry after the Artifact write fails over %s",
    async (_name, open) => {
      const failing = failingArtifacts();
      failing.fail = false;
      const registry = new Modules({ store: await open() });
      const { module } = await createModuleProjects({
        artifacts: failing.artifacts,
        store: registry,
      }).create({ id, name: "Notes", source });
      const management = createModuleManagement({
        artifacts: failing.artifacts,
        programs: {
          delete: () => Promise.resolve(),
          selectVersion: () => Promise.reject(new Error("unused")),
        },
        store: registry,
      });
      failing.fail = true;
      await expect(management.deleteModule({ moduleId: id })).rejects.toThrow(
        "simulated Artifact commit failure"
      );
      expect(await registry.getModule(id)).toEqual(module);
      failing.fail = false;
      await management.deleteModule({ moduleId: id });
      expect(await registry.getModule(id)).toBe(null);
      expect((await failing.artifacts.get(module.artifactId))?.status).toBe(
        "archived"
      );
    }
  );
});
