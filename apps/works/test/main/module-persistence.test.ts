import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { contentIdSchema } from "@foundry/artifacts";
import { JsonArtifactStore } from "@foundry/artifacts/node";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  createModuleProjects,
  MODULE_MIME,
  type ModuleManifest,
  ModuleStoreConflictError,
  moduleIdSchema,
} from "@foundry/modules";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  createModulePersistence,
  openSqliteModulePersistence,
} from "~/main/modules/artifact-store";

const source = {
  "foundry.module.json": JSON.stringify({
    capabilities: [],
    compatibility: { gateway: "1", runtime: "bun@1" },
    format: "foundry.module-manifest/1",
    program: { entry: "outputs/packages/server/dist/index.js" },
    views: { home: { path: "/" } },
  }),
};

describe("Module persistence", () => {
  it("lets exactly one of two concurrent creates of one id register it", async () => {
    const persistence = createModulePersistence(new MemoryArtifactStore());
    const projects = createModuleProjects({
      artifacts: persistence.artifacts,
      store: persistence.modules,
    });
    const id = moduleIdSchema.parse("raced");

    const created = await Promise.all([
      projects.create({ id, name: "First", source }),
      projects.create({ id, name: "Second", source }),
    ]);

    expect(created.map((project) => project.idempotent).sort()).toEqual([
      false,
      true,
    ]);
    expect(created[0]?.artifactId).toBe(created[1]?.artifactId);
    const registered = await persistence.registeredArtifacts();
    expect(registered.map((entry) => entry.moduleId)).toEqual([id]);
  });

  it("lets exactly one of two concurrent registrations of one id on two Artifacts land", async () => {
    const persistence = createModulePersistence(new MemoryArtifactStore());
    const [a, b] = await Promise.all(
      ["a", "b"].map((name) =>
        persistence.artifacts.create({ name, type: MODULE_MIME })
      )
    );
    const id = moduleIdSchema.parse("raced");

    const results = await Promise.allSettled(
      [a, b].map((artifact) =>
        persistence.modules.registerModule({
          module: { artifactId: artifact?.id as never, id },
        })
      )
    );

    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(
      ModuleStoreConflictError
    );
    expect(await persistence.registeredArtifacts()).toHaveLength(1);
  });

  it("lets exactly one of two concurrent, different retained manifests for one Content land", async () => {
    const persistence = createModulePersistence(new MemoryArtifactStore());
    const artifact = await persistence.artifacts.create({
      name: "a",
      type: MODULE_MIME,
    });
    const module = { artifactId: artifact.id, id: moduleIdSchema.parse("m") };
    const contentId = contentIdSchema.parse("content");
    const manifestOf = (viewPath: string) =>
      ({
        ...JSON.parse(source["foundry.module.json"]),
        views: { home: { path: viewPath } },
      }) as ModuleManifest;

    const results = await Promise.allSettled([
      persistence.modules.retainManifest({
        contentId,
        manifest: manifestOf("/first"),
        module,
      }),
      persistence.modules.retainManifest({
        contentId,
        manifest: manifestOf("/second"),
        module,
      }),
    ]);

    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(await persistence.modules.getRetainedManifest(contentId)).toEqual(
      manifestOf("/first")
    );
  });

  it("keeps a module deleted after reopening SqliteModuleStore", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "works-sqlite-mod-"));
    onTestFinished(() =>
      rm(directory, { force: true, maxRetries: 5, recursive: true })
    );
    const artifactPath = path.join(directory, "artifacts.json");
    const databasePath = path.join(directory, "modules.sqlite");

    const first = await openSqliteModulePersistence(
      new JsonArtifactStore({ path: artifactPath }),
      { databasePath }
    );
    const id = moduleIdSchema.parse("removable-module");
    const projects = createModuleProjects({
      artifacts: first.artifacts,
      store: first.modules,
    });
    await projects.create({ id, name: "Removable", source });
    expect(await first.modules.getModule(id)).not.toBeNull();

    await first.modules.deleteModule({ moduleId: id });
    expect(await first.modules.getModule(id)).toBeNull();
    expect(await first.registeredArtifacts()).toEqual([]);
    first.close();

    const reopened = await openSqliteModulePersistence(
      new JsonArtifactStore({ path: artifactPath }),
      { databasePath }
    );
    onTestFinished(() => reopened.close());
    expect(await reopened.modules.getModule(id)).toBeNull();
    expect(await reopened.registeredArtifacts()).toEqual([]);
  });
});
