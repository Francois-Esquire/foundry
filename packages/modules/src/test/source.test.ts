import {
  Artifacts,
  artifactIdSchema,
  type Content,
  contentIdSchema,
  type FileInputs,
} from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  createDisabledInstallation,
  createModuleManagement,
  createModuleProjects,
  createModuleVersions,
  defineModule,
  encodeModulePackage,
  importModulePackage,
  installationIdSchema,
  MODULE_CONTENT_MANIFEST_PATH,
  MODULE_MIME,
  MODULE_SOURCE_LIMITS,
  ModuleCrossStoreError,
  ModuleManifestValidationError,
  ModuleProjectError,
  ModuleSourceAdmissionError,
  ModuleStoreConflictError,
  Modules,
  moduleIdSchema,
  parseModuleManifest,
  pruneRetainedManifests,
} from "@foundry/modules";
import { MemoryModuleStore } from "@foundry/modules/store/memory";
import { SqliteModuleStore } from "@foundry/modules/store/sqlite";
import { describe, expect, it } from "vitest";
import { failingArtifacts } from "./helpers/failing-artifacts";
import {
  PROGRAM_FILES,
  STRICT_MANIFEST,
  VALID_MANIFEST,
} from "./helpers/module-fixture";
import { builtManifest, weatherRequest } from "./helpers/published-module";
import { faultySourceRegistry } from "./helpers/source-faulty-registry";
import {
  addBlob,
  alteredPackage,
  embeddingManifest,
  encodeVersion,
  packagedFixture,
} from "./helpers/source-fixtures";
import { libsqlDatabases } from "./helpers/sqlite";

const WEATHER = "host.weather.read";

const memoryDatabases = libsqlDatabases("memory");

const fileDatabases = libsqlDatabases("file");

const SOURCE_STORES = [
  ["MemoryModuleStore", () => Promise.resolve(new MemoryModuleStore())],
  [
    "SqliteModuleStore",
    async () =>
      new SqliteModuleStore({
        database: await memoryDatabases.open(),
        scope: "workspace",
      }),
  ],
] as const;

type Thrown = string | (new (message: string) => Error);

const GIB = 1024 * 1024 * 1024;

const sourceCatalog = { capabilities: [] };

const encoder = new TextEncoder();

function outputs(text: string) {
  return { "packages/server/dist/index.js": encoder.encode(text) };
}

const authored = {
  "bun.lock": "captured lock",
  "foundry.module.json": JSON.stringify(builtManifest()),
  "src/index.ts": "export {};",
};

function sortedIds(ids: readonly string[]): string[] {
  return [...ids].sort((left, right) => left.localeCompare(right));
}

describe.each(SOURCE_STORES)("Module source over %s", (_name, open) => {
  it("drives a project from creation to a published, packaged and imported version", async () => {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const registry = new Modules({
      artifactOfContent: async (contentId) =>
        (await artifacts.getContent(contentId))?.artifactId ?? null,
      store: await open(),
    });
    const projects = createModuleProjects({ artifacts, store: registry });
    const id = moduleIdSchema.parse("notes");

    const created = await projects.create({
      id,
      name: "Notes",
      source: authored,
    });
    expect(created.idempotent, "create").toBe(false);
    expect(
      await projects.create({ id, name: "Again", source: authored }),
      "create again"
    ).toEqual({ ...created, idempotent: true });
    expect((await artifacts.list()).items, "create").toHaveLength(1);
    expect((await artifacts.get(created.artifactId))?.name, "create").toBe(
      "Notes"
    );
    expect(
      (await artifacts.listContents(created.artifactId))[0],
      "create"
    ).toMatchObject({ state: "ready", tag: null });
    expect((await registry.listInstallations()).items, "create").toEqual([]);
    const opened = await projects.workspaceSource({ moduleId: id });
    expect(opened.source, "open").toEqual(authored);

    const attributed = await projects.saveWorkspaceSource({
      expected: opened.binding,
      metadata: { origin: { runId: "rn-1" } },
      moduleId: id,
      source: { ...authored, "src/index.ts": "export const one = 1;" },
    });
    const attributedContent = await artifacts.getContent(attributed.contentId);
    expect(attributedContent?.metadata, "attributed save").toMatchObject({
      origin: { runId: "rn-1" },
    });
    expect(attributedContent?.metadata.entry, "attributed save").toBe(
      undefined
    );
    expect(attributedContent?.revision, "attributed save").toBe(
      attributed.revision
    );
    expect(attributedContent?.updatedAt, "attributed save").toBe(
      attributed.updatedAt
    );

    const incomplete = { ...authored, "foundry.module.json": "{" };
    const draft = await projects.saveWorkspaceSource({
      expected: attributed,
      moduleId: id,
      source: incomplete,
    });
    expect(
      (await projects.workspaceSource({ moduleId: id })).source,
      "incomplete manifest edit"
    ).toEqual(incomplete);

    const edited = {
      ...authored,
      "foundry.module.json": JSON.stringify(
        builtManifest([], { resources: { cpus: 1 } })
      ),
    };
    const manifestEdit = await projects.saveWorkspaceSource({
      expected: draft,
      moduleId: id,
      source: edited,
    });
    expect(
      await artifacts.listContents(created.artifactId),
      "manifest edit"
    ).toHaveLength(1);

    const first = await projects.publish({
      catalog: sourceCatalog,
      expected: manifestEdit,
      metadata: { origin: { runId: "build-1" } },
      moduleId: id,
      outputs: outputs("export const tag = 1;"),
      source: { ...edited, "bun.lock": "resolved" },
      tag: "1.0.0",
    });
    expect(first.version, "publish").toMatchObject({
      moduleId: id,
      tag: "1.0.0",
    });
    expect(first.binding.contentId, "publish").toBe(first.version.contentId);
    const firstContent = await artifacts.getContent(first.version.contentId);
    expect(firstContent, "publish").toMatchObject({
      metadata: { origin: { runId: "build-1" } },
      state: "frozen",
      tag: "1.0.0",
    });
    expect(Object.keys(firstContent?.tree ?? {}), "publish").toEqual(
      expect.arrayContaining([
        "outputs/packages/server/dist/index.js",
        "source/bun.lock",
        MODULE_CONTENT_MANIFEST_PATH,
      ])
    );
    const published = await projects.workspaceSource({ moduleId: id });
    expect(published.binding, "after publish").toEqual(first.binding);
    expect(published.source["bun.lock"], "after publish").toBe("resolved");

    const revised = await projects.saveWorkspaceSource({
      expected: published.binding,
      moduleId: id,
      source: { ...published.source, "src/index.ts": "export const two = 2;" },
    });
    expect(revised.contentId, "revise frozen").not.toBe(
      first.binding.contentId
    );
    expect(
      (await artifacts.getContent(first.version.contentId))?.state,
      "revise frozen"
    ).toBe("frozen");
    const revisedContent = await artifacts.getContent(revised.contentId);
    expect(
      revisedContent?.tree["outputs/packages/server/dist/index.js"],
      "revise frozen"
    ).toBe(undefined);

    const nextSource = {
      ...(await projects.workspaceSource({ moduleId: id })).source,
      "foundry.module.json": JSON.stringify(
        builtManifest([], { resources: { cpus: 2 } })
      ),
    };
    const nextSaved = await projects.saveWorkspaceSource({
      expected: revised,
      moduleId: id,
      source: nextSource,
    });
    const second = await projects.publish({
      catalog: sourceCatalog,
      expected: nextSaved,
      moduleId: id,
      outputs: outputs("export const tag = 2;"),
      source: nextSource,
      tag: "1.1.0",
    });

    const versions = createModuleVersions({ artifacts, store: registry });
    expect(
      await versions.get({ contentId: first.version.contentId, moduleId: id }),
      "load version"
    ).toEqual(first.version);
    const ordered = sortedIds([
      first.version.contentId,
      second.version.contentId,
    ]);
    const listed = await versions.list({ moduleId: id });
    expect(
      listed.items.map((version) => version.contentId),
      "list versions"
    ).toEqual(ordered);
    expect(listed.total, "list versions").toBe(2);
    const page = await versions.list({ moduleId: id, page: { limit: 1 } });
    expect(
      page.items.map((version) => version.contentId),
      "first page"
    ).toEqual(ordered.slice(0, 1));
    const rest = await versions.list({
      moduleId: id,
      page: { cursor: page.nextCursor, limit: 1 },
    });
    expect(
      rest.items.map((version) => version.contentId),
      "second page"
    ).toEqual(ordered.slice(1));
    expect(rest.nextCursor, "second page").toBe(undefined);
    expect(
      await versions.list({ moduleId: moduleIdSchema.parse("missing") }),
      "list missing"
    ).toMatchObject({ items: [], total: 0 });

    const retained = parseModuleManifest({
      ...second.version.manifest,
      resources: { cpus: 3 },
    });
    await registry.retainManifest({
      contentId: first.version.contentId,
      manifest: first.version.manifest,
      module: created.module,
    });
    await registry.retainManifest({
      contentId: second.version.contentId,
      manifest: retained,
      module: created.module,
    });
    expect(
      (
        await versions.get({
          contentId: second.version.contentId,
          moduleId: id,
        })
      )?.manifest,
      "retained manifest"
    ).toEqual(retained);
    for (const pass of ["prune", "prune again"]) {
      await pruneRetainedManifests({ artifacts, store: registry });
      expect(
        (await registry.listRetainedManifests()).map(
          ({ contentId }) => contentId
        ),
        pass
      ).toEqual([second.version.contentId]);
    }
    const retainedVersion = await versions.get({
      contentId: second.version.contentId,
      moduleId: id,
    });
    if (retainedVersion === null) {
      throw new Error("Expected the retained version");
    }
    await expect(
      encodeVersion(artifacts, created.module, retainedVersion),
      "export with a disagreeing retained manifest"
    ).rejects.toThrow("Cannot export a legacy version");
    await registry.dropRetainedManifest(second.version.contentId);

    expect(
      createDisabledInstallation({
        id: installationIdSchema.parse("installation-1"),
        now: Date.parse("2026-08-08T00:00:00.000Z"),
        version: first.version,
      }),
      "disabled installation"
    ).toMatchObject({
      contentId: first.version.contentId,
      enabled: false,
      generation: 0,
      status: "idle",
    });

    const firstPackage = await encodeVersion(
      artifacts,
      created.module,
      first.version
    );
    const target = new Artifacts({ store: new MemoryArtifactStore() });
    const imports = new Modules({ store: await open() });
    const imported = await importModulePackage({
      artifacts: target,
      encoded: firstPackage,
      modules: imports,
    });
    expect(imported, "import new Artifact").toMatchObject({
      artifactId: created.artifactId,
      digest: first.version.digest,
      moduleId: id,
      tag: "1.0.0",
    });
    const landed = await target.get(created.artifactId);
    expect(landed, "import new Artifact").toMatchObject({
      name: "Notes",
      status: "published",
      type: MODULE_MIME,
    });
    expect(landed?.content, "import new Artifact").toMatchObject({
      digest: first.version.digest,
      state: "frozen",
      tag: "1.0.0",
    });
    expect(await imports.getModule(id), "import new Artifact").toEqual(
      created.module
    );
    expect(
      await imports.listRetainedManifests(),
      "import embeds its manifest"
    ).toEqual([]);
    expect(
      await createModuleVersions({ artifacts: target, store: imports }).get({
        contentId: imported.contentId,
        moduleId: id,
      }),
      "import new Artifact"
    ).toEqual(imported);

    const again = await importModulePackage({
      artifacts: target,
      encoded: firstPackage,
      modules: imports,
    });
    expect(again.contentId, "same tag reused").toBe(imported.contentId);
    expect(
      await target.listContents(created.artifactId, { state: "frozen" }),
      "same tag reused"
    ).toHaveLength(1);

    const secondImported = await importModulePackage({
      artifacts: target,
      encoded: await encodeVersion(artifacts, created.module, second.version),
      modules: imports,
    });
    expect(secondImported.tag, "second version added").toBe("1.1.0");
    expect(
      (await target.listContents(created.artifactId, { state: "frozen" })).map(
        (content) => content.tag
      ),
      "second version added"
    ).toEqual(["1.0.0", "1.1.0"]);

    const strict = await packagedFixture({
      manifest: STRICT_MANIFEST,
      moduleId: "strict",
    });
    const outputOnly = await importModulePackage({
      artifacts: target,
      encoded: strict.encoded,
      modules: imports,
    });
    expect(
      await imports.getRetainedManifest(outputOnly.contentId),
      "import output-only"
    ).toEqual(parseModuleManifest(STRICT_MANIFEST));
    expect(
      await createModuleVersions({ artifacts: target, store: imports }).get({
        contentId: outputOnly.contentId,
        moduleId: strict.module.id,
      }),
      "import output-only"
    ).toEqual(outputOnly);
  });

  it("completes create and import on a retry after either store's write fails", async () => {
    const id = moduleIdSchema.parse("notes");
    const failing = failingArtifacts();
    const registry = new Modules({ store: await open() });
    const projects = createModuleProjects({
      artifacts: failing.artifacts,
      store: registry,
    });
    await expect(
      projects.create({ id, name: "Notes", source: authored }),
      "Artifact write fails"
    ).rejects.toThrow("simulated Artifact commit failure");
    expect(await registry.getModule(id), "Artifact write fails").toBe(null);
    failing.fail = false;
    const created = await projects.create({
      id,
      name: "Notes",
      source: authored,
    });
    expect(created.idempotent, "retry").toBe(false);
    expect(await registry.getModule(id), "retry").toEqual(created.module);

    const plain = new Artifacts({ store: new MemoryArtifactStore() });
    const second = new Modules({ store: await open() });
    const down: { refuse: boolean } = { refuse: true };
    const refusing = faultySourceRegistry(second, (commands) => ({
      registerModule: (input) =>
        down.refuse
          ? Promise.reject(new Error("registry unavailable"))
          : commands.registerModule(input),
      retainManifest: (input) =>
        down.refuse
          ? Promise.reject(new Error("registry unavailable"))
          : commands.retainManifest(input),
    }));
    const guarded = createModuleProjects({ artifacts: plain, store: refusing });
    await expect(
      guarded.create({ id, name: "Notes", source: authored }),
      "registration fails"
    ).rejects.toThrow("registry unavailable");
    expect(await second.getModule(id), "registration fails").toBe(null);
    expect(
      (await plain.list({ includeArchived: true })).items.map(
        (artifact) => artifact.status
      ),
      "registration fails"
    ).toEqual(["archived"]);
    down.refuse = false;
    const recreated = await guarded.create({
      id,
      name: "Notes",
      source: authored,
    });
    expect(
      (await plain.get(recreated.artifactId))?.status,
      "registration retry"
    ).not.toBe("archived");

    const strict = await packagedFixture({ manifest: STRICT_MANIFEST });
    const importTarget = new Artifacts({ store: new MemoryArtifactStore() });
    const importRegistry = new Modules({ store: await open() });
    down.refuse = true;
    const importRefusing = faultySourceRegistry(importRegistry, (commands) => ({
      retainManifest: (input) =>
        down.refuse
          ? Promise.reject(new Error("registry unavailable"))
          : commands.retainManifest(input),
    }));
    await expect(
      importModulePackage({
        artifacts: importTarget,
        encoded: strict.encoded,
        modules: importRefusing,
      }),
      "import registration fails"
    ).rejects.toThrow("registry unavailable");
    expect(
      await importTarget.get(strict.artifact.id),
      "import registration fails"
    ).not.toBe(null);
    expect(
      await importRegistry.getModule(strict.module.id),
      "import registration fails"
    ).toBe(null);
    down.refuse = false;
    const imported = await importModulePackage({
      artifacts: importTarget,
      encoded: strict.encoded,
      modules: importRefusing,
    });
    expect(
      await importRegistry.getRetainedManifest(imported.contentId),
      "import retry"
    ).toEqual(imported.manifest);

    const failingTarget = failingArtifacts();
    const failingRegistry = new Modules({ store: await open() });
    await expect(
      importModulePackage({
        artifacts: failingTarget.artifacts,
        encoded: strict.encoded,
        modules: failingRegistry,
      }),
      "import Artifact write fails"
    ).rejects.toThrow("simulated Artifact commit failure");
    expect(
      await failingRegistry.getModule(strict.module.id),
      "import Artifact write fails"
    ).toBe(null);
    failingTarget.fail = false;
    const landed = await importModulePackage({
      artifacts: failingTarget.artifacts,
      encoded: strict.encoded,
      modules: failingRegistry,
    });
    expect(
      await failingRegistry.getModule(strict.module.id),
      "import Artifact retry"
    ).toEqual(strict.module);
    expect(
      await failingTarget.artifacts.getContent(landed.contentId),
      "import Artifact retry"
    ).not.toBe(null);
  });

  it("refuses an import onto another Module's Artifact or id, leaving the target as it was", async () => {
    const owned = await packagedFixture({
      artifactId: "shared-artifact",
      moduleId: "owner",
    });
    const registry = new Modules({ store: await open() });
    await registry.registerModule({ module: owned.module });
    const foreign = await packagedFixture({
      artifactId: "shared-artifact",
      moduleId: "foreign",
      tag: "2.0.0",
    });
    const before = await owned.system.listContents(owned.artifact.id);
    await expect(
      importModulePackage({
        artifacts: owned.system,
        encoded: foreign.encoded,
        modules: registry,
      }),
      "foreign Module"
    ).rejects.toThrow(
      "Artifact shared-artifact already belongs to Module owner"
    );
    expect(
      await owned.system.listContents(owned.artifact.id),
      "foreign Module"
    ).toEqual(before);
    expect(await registry.getModule(foreign.module.id), "foreign Module").toBe(
      null
    );

    const elsewhere = new Artifacts({ store: new MemoryArtifactStore() });
    const moved = await packagedFixture({
      artifactId: "moved-artifact",
      moduleId: "owner",
    });
    await expect(
      importModulePackage({
        artifacts: elsewhere,
        encoded: moved.encoded,
        modules: registry,
      }),
      "Module on another Artifact"
    ).rejects.toThrow("Module owner already belongs to another Artifact");
    expect(
      await elsewhere.get(moved.artifact.id),
      "Module on another Artifact"
    ).toBe(null);

    const next = await packagedFixture({
      artifactId: "shared-artifact",
      moduleId: "owner",
      tag: "2.0.0",
    });
    const imported = await importModulePackage({
      artifacts: owned.system,
      encoded: next.encoded,
      modules: registry,
    });
    expect(imported.tag, "owner adds a version").toBe("2.0.0");
    expect(
      (await owned.system.listContents(owned.artifact.id)).map(
        ({ tag }) => tag
      ),
      "owner adds a version"
    ).toEqual(["1.0.0", "2.0.0"]);
  });
});

describe("Module source scenarios", () => {
  async function projectFixture() {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const store = new Modules();
    const projects = createModuleProjects({ artifacts, store });
    const id = moduleIdSchema.parse("notes");
    const project = await projects.create({
      id,
      name: "Notes",
      source: authored,
    });
    const opened = await projects.workspaceSource({ moduleId: id });
    return { artifacts, id, opened, project, projects, store };
  }

  it("refuses invalid project creates, saves and publications without writing", async () => {
    const { artifacts, id, opened, projects, store } = await projectFixture();
    const other = moduleIdSchema.parse("other");
    const create = (source: Readonly<Record<string, string>>) => () =>
      projects.create({ id: other, name: "Other", source });
    const save = (source: Readonly<Record<string, string>>) => () =>
      projects.saveWorkspaceSource({
        expected: opened.binding,
        moduleId: id,
        source,
      });
    const publish =
      (change: object = {}) =>
      () =>
        projects.publish({
          catalog: sourceCatalog,
          expected: opened.binding,
          moduleId: id,
          outputs: outputs("export {};"),
          source: authored,
          tag: "1.0.0",
          ...change,
        });
    const tooLong = "a".repeat(MODULE_SOURCE_LIMITS.maxPathCharacters + 1);
    const tooMany = Object.fromEntries(
      Array.from({ length: MODULE_SOURCE_LIMITS.maxFiles }, (_, index) => [
        `src/file-${index}.ts`,
        "",
      ])
    );
    const refusals: [string, () => Promise<unknown>, Thrown][] = [
      [
        "create ../escape",
        create({ ...authored, "../escape": "" }),
        ModuleProjectError,
      ],
      [
        "create /absolute",
        create({ ...authored, "/absolute": "" }),
        ModuleProjectError,
      ],
      ["create a\\b", create({ ...authored, "a\\b": "" }), ModuleProjectError],
      [
        "create empty//part",
        create({ ...authored, "empty//part": "" }),
        ModuleProjectError,
      ],
      [
        "create nul",
        create({ ...authored, "nul\0path": "" }),
        ModuleProjectError,
      ],
      [
        "create collision",
        create({ ...authored, src: "conflicts" }),
        "conflicting paths",
      ],
      [
        "create without manifest",
        create({ "src/index.ts": "" }),
        "has no manifest",
      ],
      [
        "create malformed manifest",
        create({ "foundry.module.json": "{}" }),
        ModuleProjectError,
      ],
      [
        "create over limits",
        create({ ...authored, [tooLong]: "" }),
        ModuleSourceAdmissionError,
      ],
      [
        "save over limits",
        save({ ...authored, [tooLong]: "" }),
        ModuleSourceAdmissionError,
      ],
      ["save empty source", save({}), "has no source"],
      [
        "save unregistered",
        () =>
          projects.saveWorkspaceSource({
            expected: opened.binding,
            moduleId: other,
            source: authored,
          }),
        "is not registered",
      ],
      [
        "open unregistered",
        () => projects.workspaceSource({ moduleId: other }),
        "is not registered",
      ],
      [
        "publish too many files",
        publish({ source: { ...authored, ...tooMany } }),
        ModuleSourceAdmissionError,
      ],
      [
        "publish outside dist",
        publish({
          outputs: { "packages/server/src/index.ts": new Uint8Array() },
        }),
        "outside a package dist directory",
      ],
      [
        "publish uncatalogued capability",
        publish({
          source: {
            ...authored,
            "foundry.module.json": JSON.stringify(
              builtManifest([weatherRequest(["Oslo"])])
            ),
          },
        }),
        WEATHER,
      ],
      [
        "publish missing entry",
        publish({
          outputs: { "packages/app/dist/index.html": encoder.encode("<p>") },
        }),
        "outputs/packages/server/dist/index.js",
      ],
      [
        "publish non-SemVer tag",
        publish({ tag: "latest" }),
        ModuleManifestValidationError,
      ],
      [
        "publish unregistered",
        publish({ moduleId: other }),
        "is not registered",
      ],
      [
        "publish beyond the host",
        publish({
          source: {
            ...authored,
            "foundry.module.json": JSON.stringify(
              builtManifest([], { resources: { memoryBytes: 4 * GIB } })
            ),
          },
        }),
        "cannot run on this host",
      ],
    ];
    for (const [stage, attempt, error] of refusals) {
      await expect(attempt(), stage).rejects.toThrow(error);
    }
    expect((await artifacts.list()).items, "nothing created").toHaveLength(1);
    expect(await store.getModule(other), "nothing registered").toBe(null);
    expect(
      await projects.workspaceSource({ moduleId: id }),
      "nothing saved"
    ).toEqual(opened);

    await projects.saveWorkspaceSource({
      expected: opened.binding,
      moduleId: id,
      source: { ...authored, "src/edit.ts": "edited" },
    });
    const stale = publish();
    await expect(stale(), "publish stale binding").rejects.toThrow(
      ModuleStoreConflictError
    );
    await expect(stale(), "publish stale binding").rejects.toThrow(
      "changed during the build"
    );
    await expect(save(authored)(), "save stale binding").rejects.toThrow(
      ModuleStoreConflictError
    );
    const fresh = await projects.workspaceSource({ moduleId: id });
    const release = () =>
      projects.publish({
        catalog: sourceCatalog,
        expected: fresh.binding,
        moduleId: id,
        outputs: outputs("export {};"),
        source: fresh.source,
        tag: "1.0.0",
      });
    const released = await release();
    const rereleased = await projects.publish({
      catalog: sourceCatalog,
      expected: released.binding,
      moduleId: id,
      outputs: outputs("export {};"),
      source: fresh.source,
      tag: "1.0.1",
    });
    expect(rereleased.version.tag, "re-release without an edit").toBe("1.0.1");
    await expect(
      projects.publish({
        catalog: sourceCatalog,
        expected: rereleased.binding,
        moduleId: id,
        outputs: outputs("export {};"),
        source: fresh.source,
        tag: "1.0.0",
      }),
      "publish taken tag"
    ).rejects.toThrow("This release version already exists");
    expect(
      (
        await artifacts.listContents(fresh.binding.artifactId, {
          state: "frozen",
          tagged: true,
        })
      ).map((version) => version.tag),
      "releases"
    ).toEqual(["1.0.0", "1.0.1"]);
  });

  it("fences concurrent editors so only one save of a binding lands", async () => {
    const { artifacts, id, opened, projects } = await projectFixture();
    const first = { ...authored, "src/index.ts": "export const first = 1;" };
    const second = { ...authored, "src/index.ts": "export const second = 2;" };
    const results = await Promise.allSettled(
      [first, second].map((source) =>
        projects.saveWorkspaceSource({
          expected: opened.binding,
          moduleId: id,
          source,
        })
      )
    );
    expect(
      results.map((result) => result.status),
      "one save lands"
    ).toEqual(["fulfilled", "rejected"]);
    const [, rejected] = results;
    expect(
      rejected?.status === "rejected" ? rejected.reason : null,
      "the other conflicts"
    ).toBeInstanceOf(ModuleStoreConflictError);
    const saved = await projects.workspaceSource({ moduleId: id });
    expect(saved.source, "first editor wins").toEqual(first);
    expect(saved.binding.revision, "first editor wins").toBeGreaterThan(
      opened.binding.revision
    );
    expect(
      (await artifacts.getContent(saved.binding.contentId))?.state,
      "first editor wins"
    ).toBe("ready");
  });

  it("refuses packages and exports that do not hold together, persisting nothing", async () => {
    const source = await packagedFixture();
    const embedded = await packagedFixture({
      files: embeddingManifest(VALID_MANIFEST),
    });
    const alter = (fn: Parameters<typeof alteredPackage>[1], redigest = true) =>
      alteredPackage(source.encoded, fn, { redigest });
    const unsupported = (node: object) =>
      alter((envelope) => {
        envelope.content.tree["outputs/unsupported"] = node as never;
      });
    const disagreeing = (text: string) =>
      alteredPackage(
        embedded.encoded,
        async (envelope) => {
          const bytes = encoder.encode(text);
          const digest = await addBlob(envelope, bytes);
          envelope.content.tree[MODULE_CONTENT_MANIFEST_PATH] = {
            bytes: bytes.length,
            digest,
            mime: "application/json",
            type: "file",
          };
        },
        { redigest: true }
      );
    const imports: [string, Promise<string>, string][] = [
      [
        "symlink output",
        unsupported({ target: "program/server.js", type: "symlink" }),
        "must be a file or directory",
      ],
      [
        "socket output",
        unsupported({ type: "socket" }),
        "must be a file or directory",
      ],
      [
        "device output",
        unsupported({ type: "device" }),
        "must be a file or directory",
      ],
      [
        "pipe output",
        unsupported({ type: "pipe" }),
        "must be a file or directory",
      ],
      [
        "embedded manifest disagrees",
        disagreeing(
          JSON.stringify({ ...VALID_MANIFEST, views: { home: { path: "/" } } })
        ),
        "disagrees with its embedded source",
      ],
      [
        "embedded manifest unparseable",
        disagreeing("{ not json"),
        "embedded Manifest source is invalid",
      ],
      [
        "Content digest changed",
        alter((envelope) => {
          envelope.content.digest = "not-the-real-digest";
        }, false),
        "Content digest mismatch",
      ],
      [
        "blob bytes changed",
        alter((envelope) => {
          for (const digest of Object.keys(envelope.content.blobs)) {
            envelope.content.blobs[digest] = "bm90LXRoZS1yZWFsLWJ5dGVz";
          }
        }, false),
        "blob digest mismatch",
      ],
      [
        "Manifest entry absent",
        alter((envelope) => {
          envelope.content.manifest.program.entry =
            "outputs/program/missing.js";
        }, false),
        "absent from the Content tree",
      ],
      [
        "Manifest digest changed",
        alter((envelope) => {
          envelope.content.manifest.capabilities.push({
            alias: "network",
            capability: "host.network.fetch",
            reason: "Fetches data",
            required: false,
            version: 1,
          });
        }, false),
        "Manifest digest mismatch",
      ],
      [
        "not a package",
        Promise.resolve("{}"),
        "Unsupported Module Package format",
      ],
      ["not JSON", Promise.resolve("{"), "not valid JSON"],
      [
        "not canonical",
        Promise.resolve(JSON.stringify(JSON.parse(source.encoded), null, 1)),
        "not canonical",
      ],
      [
        "createdAt invalid",
        alter((envelope) => {
          envelope.content.createdAt = "not a date";
        }, false),
        "createdAt is invalid",
      ],
      [
        "blob not base64",
        alter((envelope) => {
          for (const digest of Object.keys(envelope.content.blobs)) {
            envelope.content.blobs[digest] = "***";
          }
        }, false),
        "not base64",
      ],
    ];
    for (const [stage, encoded, message] of imports) {
      const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
      const modules = new Modules();
      await expect(
        importModulePackage({ artifacts, encoded: await encoded, modules }),
        stage
      ).rejects.toThrow(message);
      expect(await artifacts.get(source.artifact.id), stage).toBe(null);
      expect(await modules.getModule(source.module.id), stage).toBe(null);
      expect(await modules.listRetainedManifests(), stage).toEqual([]);
    }

    const other = await packagedFixture();
    const encodes: [string, () => Promise<string>, string][] = [
      [
        "another Artifact",
        () =>
          encodeModulePackage({
            artifact: source.artifact,
            content: other.content,
            files: other.bytes,
            module: source.module,
            version: other.version,
          }),
        "belongs to another Artifact",
      ],
      [
        "another Module",
        () =>
          encodeModulePackage({
            artifact: source.artifact,
            content: source.content,
            files: source.bytes,
            module: other.module,
            version: source.version,
          }),
        "belongs to another Module",
      ],
      [
        "Content is not the version's",
        () =>
          encodeModulePackage({
            artifact: source.artifact,
            content: { ...source.content, id: other.content.id },
            files: source.bytes,
            module: source.module,
            version: source.version,
          }),
        "is not the version's Content",
      ],
      [
        "bytes do not match",
        () =>
          encodeModulePackage({
            artifact: source.artifact,
            content: source.content,
            files: { "outputs/program/server.js": encoder.encode("tampered") },
            module: source.module,
            version: source.version,
          }),
        "do not match the tree",
      ],
      [
        "legacy retained manifest disagrees",
        () =>
          packagedFixture({
            files: embeddingManifest({
              ...VALID_MANIFEST,
              views: { home: { path: "/" } },
            }),
          }).then(({ encoded }) => encoded),
        "Cannot export a legacy version",
      ],
    ];
    for (const [stage, attempt, message] of encodes) {
      await expect(Promise.resolve().then(attempt), stage).rejects.toThrow(
        message
      );
    }
  });

  it("refuses versions that are not frozen, tagged SemVer releases of the Module", async () => {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const built = (manifest: unknown = VALID_MANIFEST): FileInputs =>
      embeddingManifest(manifest);
    const artifact = await artifacts.create({
      entries: built(),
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
    const versions = createModuleVersions({ artifacts, store });
    let latest: Content = artifact.content;
    const next = async (entries: FileInputs, freeze?: { tag?: string }) => {
      const successor = await artifacts.revise({
        artifactId: artifact.id,
        changes: { put: entries, replace: true },
        contentId: latest.id,
        expectedRevision: latest.revision,
      });
      latest =
        freeze === undefined
          ? successor
          : await artifacts.freeze(successor.id, freeze);
      return latest;
    };
    const untagged = await next(built(), {});
    const nightly = await next(built(), { tag: "nightly" });
    const outputOnly = await next(PROGRAM_FILES, { tag: "1.1.0" });
    const missing = await next(
      built({ ...VALID_MANIFEST, program: { entry: "outputs/program/x.js" } }),
      { tag: "1.2.0" }
    );
    const broken = await next(
      {
        ...PROGRAM_FILES,
        [MODULE_CONTENT_MANIFEST_PATH]: { bytes: "{ not json" },
      },
      { tag: "1.3.0" }
    );
    const valid = await next(built(), { tag: "1.4.0" });
    const ready = await next(built());
    const foreign = await artifacts.create({
      entries: built(),
      freeze: { tag: "1.0.0" },
      id: artifactIdSchema.parse("artifact-2"),
      name: "Other",
      type: MODULE_MIME,
    });
    const refusals: [string, string, Thrown][] = [
      ["mutable", ready.id, "must be frozen"],
      ["untagged", untagged.id, "has no SemVer tag"],
      ["non-SemVer tag", nightly.id, ModuleManifestValidationError],
      [
        "output-only without retained manifest",
        outputOnly.id,
        "carries no Module manifest",
      ],
      ["entry absent", missing.id, "absent from the Content tree"],
      ["unparseable manifest source", broken.id, ModuleManifestValidationError],
      [
        "another Module's Artifact",
        foreign.content?.id ?? "",
        ModuleManifestValidationError,
      ],
    ];
    for (const [stage, contentId, error] of refusals) {
      await expect(
        versions.get({
          contentId: contentIdSchema.parse(contentId),
          moduleId: module.id,
        }),
        stage
      ).rejects.toThrow(error);
    }
    expect(
      await versions.get({
        contentId: artifact.content.id,
        moduleId: moduleIdSchema.parse("missing"),
      }),
      "missing Module"
    ).toBe(null);
    expect(
      await versions.get({
        contentId: contentIdSchema.parse("missing"),
        moduleId: module.id,
      }),
      "missing Content"
    ).toBe(null);
    expect(
      (await versions.list({ moduleId: module.id })).items.map(
        (version) => version.contentId
      ),
      "list skips invalid versions"
    ).toEqual(sortedIds([artifact.content.id, valid.id]));
    await store.retainManifest({
      contentId: outputOnly.id,
      manifest: parseModuleManifest(VALID_MANIFEST),
      module,
    });
    expect(
      (await versions.get({ contentId: outputOnly.id, moduleId: module.id }))
        ?.manifest,
      "output-only with retained manifest"
    ).toEqual(parseModuleManifest(VALID_MANIFEST));
  });

  it("refuses create, import and delete called inside a caller's Artifact transaction", async () => {
    const database = await fileDatabases.open();
    const registry = new Modules({
      store: new SqliteModuleStore({ database, scope: "s" }),
    });
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const projects = createModuleProjects({ artifacts, store: registry });
    const management = createModuleManagement({
      artifacts,
      programs: {
        delete: () => Promise.resolve(),
        selectVersion: () => Promise.reject(new Error("unused")),
      },
      store: registry,
    });
    const id = moduleIdSchema.parse("notes");
    const packaged = await packagedFixture();
    const inside: [string, () => Promise<unknown>][] = [
      [
        "create",
        () => projects.create({ id, name: "Notes", source: authored }),
      ],
      [
        "import",
        () =>
          importModulePackage({
            artifacts,
            encoded: packaged.encoded,
            modules: registry,
          }),
      ],
    ];
    for (const [stage, attempt] of inside) {
      await expect(
        artifacts.transaction(async () => {
          await attempt();
          throw new Error("host rollback");
        }),
        stage
      ).rejects.toBeInstanceOf(ModuleCrossStoreError);
    }
    expect(await registry.getModule(id), "nothing registered").toBe(null);
    expect(
      (await artifacts.list({ includeArchived: true })).items,
      "nothing written"
    ).toEqual([]);
    const created = await projects.create({
      id,
      name: "Notes",
      source: authored,
    });
    expect(created.idempotent, "outside a transaction").toBe(false);
    await expect(
      artifacts.transaction(() => management.deleteModule({ moduleId: id })),
      "delete"
    ).rejects.toBeInstanceOf(ModuleCrossStoreError);
    expect(await registry.getModule(id), "delete refused").toEqual(
      created.module
    );

    const hostStore = new MemoryArtifactStore();
    await hostStore.transaction(async (view) => {
      const hosted = new Artifacts({ store: view });
      await expect(
        createModuleProjects({
          artifacts: hosted,
          store: new Modules(),
        }).create({ id, name: "Notes", source: authored }),
        "host durability"
      ).rejects.toBeInstanceOf(ModuleCrossStoreError);
    });
    const deferring = {
      transaction: <T>(
        work: (
          scoped: never,
          effects: { afterCommit(effect: () => Promise<void>): void }
        ) => Promise<T>
      ) => work(undefined as never, { afterCommit: () => undefined }),
    };
    await expect(
      importModulePackage({
        artifacts: deferring,
        encoded: packaged.encoded,
        modules: new Modules(),
      }),
      "deferred afterCommit"
    ).rejects.toBeInstanceOf(ModuleCrossStoreError);
  });
});
