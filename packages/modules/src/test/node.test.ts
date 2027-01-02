import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { ArtifactSubstrate, EntryInputs } from "@foundry/artifacts";
import { Artifacts, contentIdSchema } from "@foundry/artifacts";
import { nodeFileReader } from "@foundry/artifacts/node";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  installationIdSchema,
  MODULE_CONTENT_MANIFEST_PATH,
  MODULE_MIME,
  moduleIdSchema,
} from "@foundry/modules";
import {
  createModuleCheckouts,
  createModuleInstallationFiles,
  createModuleSelectedCheckouts,
  ModuleCheckoutError,
  ModuleInstallationFilesError,
} from "@foundry/modules/node";
import { describe, expect, it } from "vitest";

import { moduleFixture, VALID_MANIFEST } from "./helpers/module-fixture";
import {
  contents,
  installationHost,
  installationId,
  LEGACY_ENTRIES,
  missing,
  mode,
  seedLegacy,
  substitutedBytes,
  supervisedHost,
  temporaryDirectory,
  tree,
} from "./helpers/node-host";
import { publishedModule } from "./helpers/published-module";

const SERVER = "outputs/packages/server/dist/index.js";

function tag(version: string) {
  return `export const tag = "${version}";`;
}

async function programContent(
  files: EntryInputs = {
    "outputs/program/server.js": { bytes: "export const server = 1;" },
    [MODULE_CONTENT_MANIFEST_PATH]: { bytes: JSON.stringify(VALID_MANIFEST) },
    "source/src/index.ts": { bytes: "export {};" },
  }
) {
  const root = path.join(
    await temporaryDirectory("foundry-module-checkouts-"),
    "checkouts"
  );
  const { system, content } = await moduleFixture({ files });
  const version = {
    contentId: content.id,
    digest: content.digest,
    moduleId: moduleIdSchema.parse("checkouts"),
  };
  return { content, root, system, version };
}

describe("node", () => {
  it("carries an Installation's program and files across its life on disk", async () => {
    const host = await installationHost({ quotaBytes: 4096 });
    const module = await publishedModule();
    const v1 = await module.publish("1.0.0");
    const v2 = await module.publish("2.0.0");

    const programRoot = path.join(host.base, "programs");
    const programs = createModuleCheckouts({
      artifacts: module.artifacts,
      root: programRoot,
    });
    const filled = await programs.ensure({ version: v1 });
    expect(path.dirname(filled.hostPath), "fill").toBe(programRoot);
    expect(await tree(filled.hostPath), "fill").toEqual([
      "outputs/",
      "outputs/packages/",
      "outputs/packages/server/",
      "outputs/packages/server/dist/",
      SERVER,
    ]);
    expect(
      await readFile(path.join(filled.hostPath, SERVER), "utf8"),
      "fill"
    ).toBe(tag("1.0.0"));
    expect(await mode(path.join(filled.hostPath, SERVER)), "fill").toBe(0o444);
    const inode = (await stat(filled.hostPath)).ino;

    expect(await programs.ensure({ version: v1 }), "reuse").toEqual(filled);
    expect((await stat(filled.hostPath)).ino, "reuse").toBe(inode);
    expect(await readdir(programRoot), "reuse").toEqual([
      path.basename(filled.hostPath),
    ]);

    await writeFile(path.join(filled.hostPath, "outputs/injected.js"), "x");
    expect(await programs.ensure({ version: v1 }), "refill").toEqual(filled);
    expect(await tree(filled.hostPath), "refill").not.toContain(
      "outputs/injected.js"
    );
    expect(
      (await readdir(programRoot)).filter((name) =>
        name.startsWith(".corrupt-")
      ),
      "refill"
    ).toHaveLength(1);

    const folder = path.join(host.base, "selected", module.moduleId);
    const checkout = path.join(folder, "artifact");
    const selected = createModuleSelectedCheckouts({
      artifacts: module.artifacts,
      checkoutPath: (moduleId) =>
        path.join(host.base, "selected", moduleId, "artifact"),
    });
    const server = () => readFile(path.join(checkout, SERVER), "utf8");
    const scratch = async () =>
      (await readdir(folder)).filter((name) => name.startsWith("."));

    expect(
      await selected.select(v1, () => Promise.resolve("one")),
      "select"
    ).toBe("one");
    expect(await server(), "select").toBe(tag("1.0.0"));
    expect(await mode(path.join(checkout, SERVER)), "select").toBe(0o444);

    let during = "";
    await selected.select(v2, async () => {
      during = await server();
    });
    expect(during, "swap").toBe(tag("2.0.0"));
    expect(await readdir(checkout), "swap").toEqual(["outputs"]);
    expect(await scratch(), "swap").toEqual([]);

    await expect(
      selected.select(v1, () => Promise.reject(new Error("record failed"))),
      "failed record"
    ).rejects.toThrow("record failed");
    expect(await server(), "failed record").toBe(tag("2.0.0"));
    expect(await scratch(), "failed record").toEqual([]);

    expect(
      (await selected.ensure({ version: v2 })).hostPath,
      "ensure selected"
    ).toBe(checkout);
    expect(await server(), "ensure selected").toBe(tag("2.0.0"));

    await seedLegacy(host.live);
    await mkdir(path.join(host.legacy, "snapshots"));
    await writeFile(path.join(host.legacy, "snapshots", "old.sqlite"), "old");
    const prepared = await host.files.prepare({
      installationId,
      persistence: "installation",
    });
    expect(prepared, "prepare").toEqual({
      hostPath: host.directory,
      installationId,
    });
    expect(await mode(host.directory), "prepare").toBe(0o700);
    expect(await mode(host.root), "prepare").toBe(0o700);
    expect(await contents(host.directory), "legacy move").toEqual(
      LEGACY_ENTRIES
    );
    expect(await missing(host.live), "legacy move").toBe(true);
    expect(await readdir(host.legacy), "legacy move").toEqual(["snapshots"]);
    await expect(
      host.files.prepare({ installationId, persistence: "installation" }),
      "prepare again"
    ).resolves.toEqual(prepared);
    expect(await contents(host.directory), "prepare again").toEqual(
      LEGACY_ENTRIES
    );

    await host.files.backup(installationId);
    expect(await contents(host.backups), "backup").toEqual({
      "data.sqlite.bak": "main",
    });
    expect(
      await mode(path.join(host.backups, "data.sqlite.bak")),
      "backup"
    ).toBe(0o600);
    expect(await mode(host.backups), "backup").toBe(0o700);
    await writeFile(host.database, "later");
    await host.files.backup(installationId);
    expect(await contents(host.backups), "backup held").toEqual({
      "data.sqlite.bak": "main",
    });

    await writeFile(host.database, "half migrated");
    await writeFile(path.join(host.directory, "upload.bin"), "kept");
    expect(await host.files.restoreBackup(installationId), "restore").toBe(
      true
    );
    expect(await contents(host.directory), "restore").toEqual({
      "data.sqlite": "main",
      "notes.txt": "arbitrary",
      "upload.bin": "kept",
    });
    await writeFile(host.database, "half migrated again");
    expect(
      await host.files.restoreBackup(installationId),
      "restore again"
    ).toBe(true);
    expect(await readFile(host.database, "utf8"), "restore again").toBe("main");

    await host.files.discardBackup(installationId);
    await host.files.discardBackup(installationId);
    expect(await host.files.restoreBackup(installationId), "discard").toBe(
      false
    );
    expect(await readFile(host.database, "utf8"), "discard").toBe("main");

    const oversize = path.join(host.directory, "big.bin");
    await writeFile(oversize, "x".repeat(8192));
    await expect(host.files.release(installationId), "quota").rejects.toThrow(
      "quota"
    );
    await expect(
      host.files.prepare({ installationId, persistence: "installation" }),
      "quota"
    ).rejects.toThrow("quota");
    await expect(host.files.backup(installationId), "quota").rejects.toThrow(
      "quota"
    );
    await host.files.discardBackup(installationId);
    await rm(oversize);
    await expect(
      host.files.release(installationId),
      "release"
    ).resolves.toBeUndefined();

    const run = await host.files.prepare({
      installationId,
      persistence: "none",
    });
    expect(run, "run without persistence").toEqual({
      hostPath: host.ephemeral,
      installationId,
    });
    expect(await mode(host.ephemeral), "run without persistence").toBe(0o700);
    expect(await readdir(host.ephemeral), "run without persistence").toEqual(
      []
    );
    await writeFile(path.join(host.ephemeral, "cache.txt"), "run");
    await host.files.release(installationId);
    expect(await missing(host.ephemeral), "run released").toBe(true);
    expect(await readFile(host.database, "utf8"), "run released").toBe("main");

    await host.files.backup(installationId);
    await host.files.delete(installationId);
    expect(await missing(host.directory), "delete").toBe(true);
    expect(await missing(host.backups), "delete").toBe(true);
    expect(await missing(host.legacy), "delete").toBe(true);
    expect(await readdir(host.legacyRoot), "delete").toEqual([]);
    await expect(
      host.files.delete(installationId),
      "delete again"
    ).resolves.toBeUndefined();
  });

  it("refuses what it cannot check out or name, and leaves nothing behind", async () => {
    const { root, system, content, version } = await programContent();
    const checkouts = createModuleCheckouts({ artifacts: system, root });
    const ready = await system.revise({
      artifactId: content.artifactId,
      contentId: content.id,
      expectedRevision: content.revision,
    });
    const sourceOnly = await programContent({
      "source/src/index.ts": { bytes: "export {};" },
    });
    const module = await publishedModule();
    const v1 = await module.publish("1.0.0");
    const selectedRoot = await temporaryDirectory("foundry-selected-");
    const selected = createModuleSelectedCheckouts({
      artifacts: module.artifacts,
      checkoutPath: (moduleId) => path.join(selectedRoot, moduleId, "artifact"),
    });
    const host = await installationHost();
    const unsafe = ["../escape", "a/b", ".", "..", ".hidden"];

    const refusals: [string, () => Promise<unknown>, unknown][] = [
      [
        "missing Content",
        () =>
          checkouts.ensure({
            version: {
              ...version,
              contentId: contentIdSchema.parse("missing"),
            },
          }),
        ModuleCheckoutError,
      ],
      [
        "digest mismatch",
        () => checkouts.ensure({ version: { ...version, digest: "other" } }),
        ModuleCheckoutError,
      ],
      [
        "mutable Content",
        () =>
          checkouts.ensure({
            version: { ...version, contentId: ready.id, digest: ready.digest },
          }),
        ModuleCheckoutError,
      ],
      [
        "no runnable outputs",
        () =>
          createModuleCheckouts({
            artifacts: sourceOnly.system,
            root: sourceOnly.root,
          }).ensure({ version: sourceOnly.version }),
        "no runnable outputs",
      ],
      [
        "aborted checkout",
        () => checkouts.ensure({ signal: AbortSignal.abort(), version }),
        Error,
      ],
      [
        "substituted bytes",
        () =>
          createModuleCheckouts({
            artifacts: substitutedBytes(system, "server.js"),
            root,
          }).ensure({ version }),
        "failed byte verification",
      ],
      [
        "selected digest mismatch",
        () =>
          selected.select({ ...v1, digest: "0".repeat(64) }, () =>
            Promise.resolve()
          ),
        ModuleCheckoutError,
      ],
      ...unsafe.map((id): [string, () => Promise<unknown>, unknown] => [
        `unsafe id ${id}`,
        () =>
          host.files.prepare({
            installationId: installationIdSchema.parse(id),
            persistence: "installation",
          }),
        ModuleInstallationFilesError,
      ]),
      [
        "aborted prepare",
        () =>
          host.files.prepare({
            installationId,
            persistence: "installation",
            signal: AbortSignal.abort(),
          }),
        Error,
      ],
      [
        "unsupported persistence",
        () =>
          host.files.prepare({
            installationId,
            persistence: "session" as never,
          }),
        ModuleInstallationFilesError,
      ],
      ...[0, -1, 1.5, Number.NaN].map(
        (quotaBytes): [string, () => Promise<unknown>, unknown] => [
          `quota ${quotaBytes}`,
          async () =>
            createModuleInstallationFiles({
              quotaBytes,
              root: host.root,
              snapshotDatabase: () => Promise.resolve(),
            }),
          TypeError,
        ]
      ),
    ];
    for (const [name, act, expected] of refusals) {
      await expect(act(), name).rejects.toThrow(expected as never);
    }

    expect(await readdir(root).catch(() => []), "nothing published").toEqual(
      []
    );
    expect(await readdir(selectedRoot), "no selected folder").toEqual([]);
    expect(await missing(host.directory), "no files directory").toBe(true);
    expect(await missing(host.ephemeral), "no run directory").toBe(true);
  });

  it("publishes a checkout once when many starts race, across adapters sharing a root", async () => {
    const { root, system, content, version } = await programContent();
    const single = createModuleCheckouts({ artifacts: system, root });
    const results = await Promise.all(
      Array.from({ length: 6 }, () => single.ensure({ version }))
    );
    expect(
      new Set(results.map(({ hostPath }) => hostPath)),
      "one adapter"
    ).toEqual(new Set([path.join(root, content.digest)]));
    expect(await readdir(root), "one adapter").toEqual([content.digest]);
    await rm(root, { recursive: true });

    let arrived = 0;
    let open: () => void = () => undefined;
    const bothReading = new Promise<void>((resolve) => {
      open = resolve;
    });
    const barrier: Pick<ArtifactSubstrate, "getContent" | "readFile"> = {
      getContent: (contentId) => system.getContent(contentId),
      readFile: async (contentId, filePath) => {
        arrived += 1;
        if (arrived === 2) {
          open();
        }
        await bothReading;
        return system.readFile(contentId, filePath);
      },
    };
    const racing = await Promise.all([
      createModuleCheckouts({ artifacts: barrier, root }).ensure({ version }),
      createModuleCheckouts({ artifacts: barrier, root }).ensure({ version }),
    ]);
    expect(racing[0], "two adapters").toEqual(racing[1]);
    expect(await readdir(root), "two adapters").toEqual([content.digest]);
    expect(
      await readFile(
        path.join(root, content.digest, "outputs/program/server.js"),
        "utf8"
      ),
      "two adapters"
    ).toBe("export const server = 1;");
  });

  it("gives each run without persistence fresh files and keeps the persistent ones", async () => {
    const host = await installationHost({ quotaBytes: 16 });
    await host.files.prepare({ installationId, persistence: "installation" });
    await writeFile(host.database, "kept");
    await host.files.backup(installationId);

    const run = await host.files.prepare({
      installationId,
      persistence: "none",
    });
    expect(run.hostPath, "first run").not.toBe(host.directory);
    await writeFile(path.join(run.hostPath, "data.sqlite"), "ephemeral");
    await expect(
      host.files.restoreBackup(installationId),
      "restore during run"
    ).resolves.toBe(true);

    const restarted = createModuleInstallationFiles({
      root: host.root,
      snapshotDatabase: () => Promise.reject(new Error("unused")),
    });
    const again = await restarted.prepare({
      installationId,
      persistence: "none",
    });
    expect(await readdir(again.hostPath), "after crash").toEqual([]);

    await writeFile(path.join(host.directory, "big.bin"), "x".repeat(32));
    await expect(
      host.files.release(installationId),
      "release skips quota"
    ).resolves.toBeUndefined();
    expect(await missing(host.ephemeral), "release skips quota").toBe(true);
    await expect(
      host.files.release(installationId),
      "persistent release"
    ).rejects.toThrow("quota");
    await rm(path.join(host.directory, "big.bin"));

    await host.files.prepare({ installationId, persistence: "none" });
    await writeFile(path.join(host.ephemeral, "left.txt"), "crash");
    const back = await restarted.prepare({
      installationId,
      persistence: "installation",
    });
    expect(back.hostPath, "back to persistent").toBe(host.directory);
    expect(await missing(host.ephemeral), "back to persistent").toBe(true);
    expect(await contents(host.directory), "back to persistent").toEqual({
      "data.sqlite": "kept",
    });
    expect(await contents(host.backups), "back to persistent").toEqual({
      "data.sqlite.bak": "kept",
    });
  });

  it("runs Programs without persistence on fresh files under the supervisor until each is confirmed stopped", async () => {
    const host = await installationHost();
    const { generation, programs, runtime } = await supervisedHost(host.files);
    const launch = {
      files: "none" as const,
      resources: { cpus: 1, memoryBytes: 268_435_456 },
    };

    await programs.start({
      expectedGeneration: await generation(),
      installationId,
      launch,
    });
    expect(await readdir(host.ephemeral), "first run").toEqual(["run-1"]);
    runtime.failNextStop("VM did not stop");
    await expect(
      programs.stop({ installationId, reason: "Closed" }),
      "stop failed"
    ).rejects.toMatchObject({ code: "teardown-failed" });
    expect(await readdir(host.ephemeral), "stop failed").toEqual(["run-1"]);

    await programs.stop({ installationId, reason: "Closed" });
    expect(await missing(host.ephemeral), "stopped").toBe(true);

    await programs.start({
      expectedGeneration: await generation(),
      installationId,
      launch,
    });
    await programs.stop({ installationId, reason: "Closed" });
    expect(runtime.seen, "second run").toEqual([[], []]);
    expect(
      await lstat(host.directory).then(
        () => readdir(host.directory),
        () => []
      ),
      "persistent untouched"
    ).toEqual([]);
  });

  it("refuses file-backed external entries in Module outputs for both checkouts and selected checkouts", async () => {
    const dir = await temporaryDirectory("foundry-module-file-backed-");
    const hostSecret = path.join(dir, "host-secret.txt");
    await writeFile(hostSecret, "top-secret");
    const system = new Artifacts({
      fileReader: nodeFileReader(),
      store: new MemoryArtifactStore(),
    });
    const artifact = await system.create({
      entries: {
        "outputs/program/secret.txt": {
          file: hostSecret,
          mime: "text/plain",
        },
        [MODULE_CONTENT_MANIFEST_PATH]: {
          bytes: JSON.stringify(VALID_MANIFEST),
        },
      },
      freeze: { tag: "1.0.0" },
      name: "External File Module",
      type: MODULE_MIME,
    });
    if (!artifact.content) {
      throw new Error("Expected frozen content");
    }
    const version = {
      contentId: artifact.content.id,
      digest: artifact.content.digest,
      moduleId: moduleIdSchema.parse("external-file-module"),
    };
    const root = path.join(dir, "checkouts");
    const programs = createModuleCheckouts({
      artifacts: system,
      root,
    });
    await expect(
      programs.ensure({ version }),
      "checkouts refuse file-backed output"
    ).rejects.toThrow(ModuleCheckoutError);

    const selected = createModuleSelectedCheckouts({
      artifacts: system,
      checkoutPath: (moduleId) => path.join(dir, "selected", moduleId),
    });
    await expect(
      selected.ensure({ version }),
      "selected checkouts refuse file-backed output"
    ).rejects.toThrow(ModuleCheckoutError);
  });
});
