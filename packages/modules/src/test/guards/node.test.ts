import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { EntryInputs } from "@foundry/artifacts";
import {
  installationIdSchema,
  MODULE_CONTENT_MANIFEST_PATH,
  moduleIdSchema,
} from "@foundry/modules";
import {
  createModuleCheckouts,
  createModuleSelectedCheckouts,
  ModuleInstallationFilesError,
} from "@foundry/modules/node";
import { describe, expect, it } from "vitest";
import { moduleFixture, VALID_MANIFEST } from "../helpers/module-fixture";
import {
  contents,
  installationId as filesInstallation,
  installationHost,
  missing,
  mode,
  seedLegacy,
  temporaryDirectory,
  tree,
} from "../helpers/node-host";
import { publishedModule } from "../helpers/published-module";

describe("node", () => {
  const PROGRAM_OUTPUTS: EntryInputs = {
    "outputs/empty": { type: "directory" },
    "outputs/packages/app/dist/index.html": { bytes: "<main></main>" },
    "outputs/program/server.js": { bytes: "export const server = 1;" },
    [MODULE_CONTENT_MANIFEST_PATH]: { bytes: JSON.stringify(VALID_MANIFEST) },
    "source/src/index.ts": { bytes: "export {};" },
  };

  async function programCheckouts() {
    const root = path.join(
      await temporaryDirectory("foundry-module-checkouts-"),
      "checkouts"
    );
    const { system, content } = await moduleFixture({ files: PROGRAM_OUTPUTS });
    const version = {
      contentId: content.id,
      digest: content.digest,
      moduleId: moduleIdSchema.parse("checkouts"),
    };
    return {
      checkouts: createModuleCheckouts({ artifacts: system, root }),
      content,
      root,
      version,
    };
  }

  async function selectedCheckouts() {
    const root = await temporaryDirectory("foundry-selected-");
    const module = await publishedModule();
    const folder = path.join(root, module.moduleId);
    return {
      checkout: path.join(folder, "artifact"),
      checkouts: createModuleSelectedCheckouts({
        artifacts: module.artifacts,
        checkoutPath: (moduleId) => path.join(root, moduleId, "artifact"),
      }),
      folder,
      publish: module.publish,
      server: (checkout: string) =>
        readFile(
          path.join(checkout, "outputs/packages/server/dist/index.js"),
          "utf8"
        ),
    };
  }

  it("fills only the outputs tree, empty directories included, read-only", async () => {
    const { checkouts, content, root, version } = await programCheckouts();
    const { hostPath } = await checkouts.ensure({ version });
    expect(hostPath).toBe(path.join(root, content.digest));
    expect(await tree(hostPath)).toEqual([
      "outputs/",
      "outputs/empty/",
      "outputs/packages/",
      "outputs/packages/app/",
      "outputs/packages/app/dist/",
      "outputs/packages/app/dist/index.html",
      "outputs/program/",
      "outputs/program/server.js",
    ]);
    expect(await mode(path.join(hostPath, "outputs/program/server.js"))).toBe(
      0o444
    );
  });

  it("moves a damaged checkout aside and refills it, whatever the damage", async () => {
    const damages: [string, (hostPath: string) => Promise<unknown>][] = [
      [
        "changed bytes",
        async (hostPath) => {
          const target = path.join(hostPath, "outputs/program/server.js");
          await chmod(target, 0o644);
          await writeFile(target, "tampered");
        },
      ],
      [
        "an extra file",
        (hostPath) =>
          writeFile(path.join(hostPath, "outputs/injected.js"), "extra"),
      ],
      [
        "a missing file",
        (hostPath) => rm(path.join(hostPath, "outputs/program/server.js")),
      ],
      [
        "a missing empty directory",
        (hostPath) =>
          rm(path.join(hostPath, "outputs/empty"), { recursive: true }),
      ],
      [
        "an extra empty directory",
        (hostPath) => mkdir(path.join(hostPath, "outputs/extra")),
      ],
      [
        "a link in place of a file",
        async (hostPath) => {
          const target = path.join(hostPath, "outputs/program/server.js");
          await rm(target);
          await symlink("/etc/hosts", target);
        },
      ],
    ];
    for (const [damage, corrupt] of damages) {
      const { checkouts, content, root, version } = await programCheckouts();
      const { hostPath } = await checkouts.ensure({ version });
      await corrupt(hostPath);

      await expect(checkouts.ensure({ version }), damage).resolves.toEqual({
        hostPath,
      });
      expect(
        await readFile(
          path.join(hostPath, "outputs/program/server.js"),
          "utf8"
        ),
        damage
      ).toBe("export const server = 1;");
      const refilled = await tree(hostPath);
      expect(refilled, damage).not.toContain("outputs/injected.js");
      expect(refilled, damage).not.toContain("outputs/extra/");
      expect(refilled, damage).toContain("outputs/empty/");
      const entries = await readdir(root);
      expect(entries, damage).toContain(content.digest);
      expect(
        entries.filter((entry) => entry.startsWith(".corrupt-")),
        damage
      ).toHaveLength(1);
    }
  });

  it("puts the previous selected files back when the record fails", async () => {
    const { checkout, checkouts, folder, publish, server } =
      await selectedCheckouts();
    const v1 = await publish("1.0.0");
    const v2 = await publish("2.0.0");
    await checkouts.select(v1, () => Promise.resolve());
    await expect(
      checkouts.select(v2, () => Promise.reject(new Error("record failed")))
    ).rejects.toThrow("record failed");
    expect(await server(checkout)).toBe('export const tag = "1.0.0";');
    expect(
      (await readdir(folder)).filter((name) => name.startsWith("."))
    ).toEqual([]);
  });

  it("re-projects an interrupted swap, a different selection, and tampered files", async () => {
    const { checkout, checkouts, folder, publish, server } =
      await selectedCheckouts();
    const v1 = await publish("1.0.0");
    const v2 = await publish("2.0.0");
    await checkouts.ensure({ version: v1 });

    await rename(checkout, path.join(folder, ".artifact-aside"));
    await mkdir(path.join(folder, ".artifact-staging"));
    expect((await checkouts.ensure({ version: v1 })).hostPath).toBe(checkout);
    expect(await server(checkout)).toBe('export const tag = "1.0.0";');
    expect(
      (await readdir(folder)).filter((name) => name.startsWith("."))
    ).toEqual([]);

    await checkouts.select(v2, () => Promise.resolve());
    await checkouts.ensure({ version: v1 });
    expect(await server(checkout)).toBe('export const tag = "1.0.0";');

    const target = path.join(checkout, "outputs/packages/server/dist/index.js");
    await chmod(target, 0o644);
    await writeFile(target, "tampered");
    await checkouts.ensure({ version: v1 });
    expect(await server(checkout)).toBe('export const tag = "1.0.0";');
  });

  it("refuses a selected Version whose Content does not match and creates no folder", async () => {
    const { checkouts, folder, publish } = await selectedCheckouts();
    const v1 = await publish("1.0.0");
    await expect(
      checkouts.select({ ...v1, digest: "0".repeat(64) }, () =>
        Promise.resolve()
      )
    ).rejects.toThrow("does not match");
    expect(await missing(folder)).toBe(true);
  });

  it("removes an emptied legacy Installation directory but never the legacy root", async () => {
    const host = await installationHost();
    await seedLegacy(host.live);
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    expect(await missing(host.legacy)).toBe(true);
    expect((await stat(host.legacyRoot)).isDirectory()).toBe(true);
  });

  it("finishes an interrupted legacy move without touching what already arrived", async () => {
    const host = await installationHost();
    const entries = await seedLegacy(host.live);
    await mkdir(host.directory, { recursive: true });
    await rm(path.join(host.live, "data.sqlite"));
    await writeFile(host.database, "main");

    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    expect(await contents(host.directory)).toEqual(entries);
  });

  it("never overwrites an occupied legacy destination and keeps the legacy source", async () => {
    const host = await installationHost();
    await seedLegacy(host.live);
    await mkdir(host.directory, { recursive: true });
    await writeFile(host.database, "newer");

    await expect(
      host.files.prepare({
        installationId: filesInstallation,
        persistence: "installation",
      })
    ).rejects.toThrow("both copies were left untouched");
    expect(await readFile(host.database, "utf8")).toBe("newer");
    expect(await readFile(path.join(host.live, "data.sqlite"), "utf8")).toBe(
      "main"
    );
    await expect(host.files.backup(filesInstallation)).rejects.toBeInstanceOf(
      ModuleInstallationFilesError
    );
  });

  it("marks an empty database backup and restores it by removing the database and stale sidecars", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await host.files.backup(filesInstallation);
    expect(await readdir(host.backups)).toEqual([".data.sqlite.backup-empty"]);
    await host.files.discardBackup(filesInstallation);

    await writeFile(host.database, "");
    await host.files.backup(filesInstallation);
    expect(await readdir(host.backups)).toEqual([".data.sqlite.backup-empty"]);

    await writeFile(host.database, "failed first migration");
    await writeFile(`${host.database}-wal`, "failed frames");
    await writeFile(`${host.database}-shm`, "failed index");
    expect(await host.files.restoreBackup(filesInstallation)).toBe(true);
    expect(await readdir(host.directory)).toEqual([]);
  });

  it("restores the database without the failed version's sidecars", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "before");
    await host.files.backup(filesInstallation);
    await writeFile(host.database, "half migrated");
    await writeFile(`${host.database}-wal`, "failed version frames");
    await writeFile(`${host.database}-shm`, "failed version index");

    expect(await host.files.restoreBackup(filesInstallation)).toBe(true);
    expect(await contents(host.directory)).toEqual({ "data.sqlite": "before" });
    expect(await contents(host.backups)).toEqual({
      "data.sqlite.bak": "before",
    });
  });

  it("restores the database writable by its owner whatever the umask", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "before");
    await host.files.backup(filesInstallation);
    await writeFile(host.database, "half migrated");

    const previous = process.umask(0o277);
    try {
      expect(await host.files.restoreBackup(filesInstallation)).toBe(true);
    } finally {
      process.umask(previous);
    }
    expect(await readFile(host.database, "utf8")).toBe("before");
    expect(await mode(host.database)).toBe(0o600);
  });

  it("leaves no partial backup when the host snapshot fails", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "later");
    host.driver.failNext("injected snapshot failure");

    await expect(host.files.backup(filesInstallation)).rejects.toThrow(
      "injected snapshot failure"
    );
    expect(await contents(host.directory)).toEqual({ "data.sqlite": "later" });
    expect(await readdir(host.backups)).toEqual([]);
  });

  it("restores only the regular file the host wrote, never an entry the Program placed", async () => {
    const host = await installationHost();
    const outside = path.join(host.base, "outside.txt");
    await writeFile(outside, "host only");
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "program data");
    await symlink(outside, path.join(host.directory, "data.sqlite.bak"));
    await writeFile(path.join(host.directory, ".data.sqlite.backup-empty"), "");

    expect(await host.files.restoreBackup(filesInstallation)).toBe(false);
    expect(await readFile(host.database, "utf8")).toBe("program data");

    await host.files.backup(filesInstallation);
    expect(
      await readFile(path.join(host.backups, "data.sqlite.bak"), "utf8")
    ).toBe("program data");
    await host.files.discardBackup(filesInstallation);

    await symlink(outside, path.join(host.backups, "data.sqlite.bak"));
    await expect(
      host.files.restoreBackup(filesInstallation)
    ).rejects.toBeInstanceOf(ModuleInstallationFilesError);
    await rm(path.join(host.backups, "data.sqlite.bak"));
    await mkdir(path.join(host.backups, "data.sqlite.bak"));
    await expect(
      host.files.restoreBackup(filesInstallation)
    ).rejects.toBeInstanceOf(ModuleInstallationFilesError);
    expect(await readFile(host.database, "utf8")).toBe("program data");
    expect(await readFile(outside, "utf8")).toBe("host only");
    expect(
      (await readdir(host.directory)).filter((name) =>
        name.endsWith(".restore")
      )
    ).toEqual([]);
  });

  it("honors the empty-backup marker by its presence alone, whatever kind of entry it is", async () => {
    for (const place of [
      (marker: string) => mkdir(marker),
      (marker: string) => symlink("missing-target", marker),
    ]) {
      const host = await installationHost();
      await host.files.prepare({
        installationId: filesInstallation,
        persistence: "installation",
      });
      await writeFile(host.database, "program data");
      await mkdir(host.backups, { recursive: true });
      await place(path.join(host.backups, ".data.sqlite.backup-empty"));

      expect(await host.files.restoreBackup(filesInstallation)).toBe(true);
      expect(await readdir(host.directory)).toEqual([]);
    }
  });

  it("refuses to snapshot a database or sidecar that is not a regular file", async () => {
    const host = await installationHost();
    const outside = path.join(host.base, "outside-wal");
    await writeFile(outside, "host only");
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "before");
    await symlink(outside, `${host.database}-wal`);

    await expect(host.files.backup(filesInstallation)).rejects.toBeInstanceOf(
      ModuleInstallationFilesError
    );
    expect(await readdir(host.backups)).toEqual([]);
    expect(await readFile(outside, "utf8")).toBe("host only");

    await rm(`${host.database}-wal`);
    await rm(host.database);
    await mkdir(host.database);
    await expect(host.files.backup(filesInstallation)).rejects.toThrow(
      "not a real file"
    );
    expect(await readdir(host.backups)).toEqual([]);
  });

  it("refuses links in place of its directories and never follows them", async () => {
    const host = await installationHost();
    const outside = path.join(host.base, "outside");
    await mkdir(path.join(outside, filesInstallation), { recursive: true });
    await writeFile(path.join(outside, "host.txt"), "host only");
    await mkdir(path.join(host.root, ".ephemeral"), { recursive: true });
    await symlink(outside, host.ephemeral);

    await expect(
      host.files.prepare({
        installationId: filesInstallation,
        persistence: "none",
      })
    ).rejects.toBeInstanceOf(ModuleInstallationFilesError);
    await expect(host.files.release(filesInstallation)).rejects.toBeInstanceOf(
      ModuleInstallationFilesError
    );
    await expect(host.files.delete(filesInstallation)).rejects.toBeInstanceOf(
      ModuleInstallationFilesError
    );
    await rm(path.join(host.root, ".ephemeral"), { recursive: true });

    await symlink(outside, path.join(host.root, ".ephemeral"));
    await expect(
      host.files.prepare({
        installationId: filesInstallation,
        persistence: "none",
      })
    ).rejects.toBeInstanceOf(ModuleInstallationFilesError);
    await rm(path.join(host.root, ".ephemeral"));

    await rm(host.directory, { force: true, recursive: true });
    await symlink(outside, host.directory);
    await expect(
      host.files.prepare({
        installationId: filesInstallation,
        persistence: "installation",
      })
    ).rejects.toThrow("not a real directory");
    await expect(host.files.delete(filesInstallation)).rejects.toThrow(
      "not a real directory"
    );
    await rm(host.directory);

    await mkdir(path.join(host.root, ".backups"), { recursive: true });
    await symlink(outside, host.backups);
    await expect(host.files.backup(filesInstallation)).rejects.toThrow(
      "not a real directory"
    );
    await expect(host.files.restoreBackup(filesInstallation)).rejects.toThrow(
      "not a real directory"
    );

    expect(await readFile(path.join(outside, "host.txt"), "utf8")).toBe(
      "host only"
    );
    expect(await readdir(path.join(outside, filesInstallation))).toEqual([]);
  });

  it("removes a run whose Program took its own permissions away", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "none",
    });
    const locked = path.join(host.ephemeral, "locked");
    await mkdir(path.join(locked, "inner"), { recursive: true });
    await writeFile(path.join(locked, "inner", "file.txt"), "x");
    await chmod(path.join(locked, "inner"), 0o000);
    await chmod(locked, 0o000);

    await host.files.release(filesInstallation);
    expect(await missing(host.ephemeral)).toBe(true);
  });

  it("keeps a failed run removal for the next release or prepare", async () => {
    if (process.getuid?.() === 0) {
      return;
    }
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "none",
    });
    await writeFile(path.join(host.ephemeral, "run.txt"), "x");
    const namespace = path.join(host.root, ".ephemeral");
    await chmod(namespace, 0o500);
    try {
      await expect(host.files.release(filesInstallation)).rejects.toThrow();
      expect(await readdir(host.ephemeral)).toEqual(["run.txt"]);
    } finally {
      await chmod(namespace, 0o700);
    }
    const next = await host.files.prepare({
      installationId: filesInstallation,
      persistence: "none",
    });
    expect(await readdir(next.hostPath)).toEqual([]);
  });

  it("leaves nothing behind for an aborted run prepare and removes the run on delete", async () => {
    const host = await installationHost();
    await expect(
      host.files.prepare({
        installationId: filesInstallation,
        persistence: "none",
        signal: AbortSignal.abort(),
      })
    ).rejects.toThrow();
    expect(await missing(host.ephemeral)).toBe(true);

    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "none",
    });
    await host.files.delete(filesInstallation);
    expect(await missing(host.ephemeral)).toBe(true);
  });

  it("serializes the operations of one Installation", async () => {
    const host = await installationHost();
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "before");
    const held = host.driver.holdNext();

    const backup = host.files.backup(filesInstallation);
    await held.entered;
    const restored = host.files.restoreBackup(filesInstallation);
    held.release();
    await backup;

    await expect(restored).resolves.toBe(true);
    expect(await readFile(host.database, "utf8")).toBe("before");
  });

  it("recovers from chmod-locked dirs on delete and quota checks, handles directory-replaced databases, and blocks symlinked .backups before mkdir", async () => {
    const host = await installationHost({ quotaBytes: 4096 });
    await host.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await writeFile(host.database, "good-db");
    await host.files.backup(filesInstallation);

    await rm(host.database);
    await mkdir(path.join(host.database, "nested"), { recursive: true });
    await writeFile(path.join(host.database, "nested", "x"), "sabotage");
    expect(
      await host.files.restoreBackup(filesInstallation),
      "restoreBackup replaces directory-sabotaged database"
    ).toBe(true);
    expect(await readFile(host.database, "utf8"), "restored db content").toBe(
      "good-db"
    );

    const locked = path.join(host.directory, "locked");
    await mkdir(path.join(locked, "inner"), { recursive: true });
    await writeFile(path.join(locked, "inner", "file.txt"), "12345");
    await chmod(path.join(locked, "inner"), 0o000);
    await chmod(locked, 0o000);

    await expect(
      host.files.release(filesInstallation),
      "quota check recovers chmod-locked subdirectories"
    ).resolves.toBeUndefined();

    await chmod(path.join(locked, "inner"), 0o000);
    await chmod(locked, 0o000);
    await expect(
      host.files.delete(filesInstallation),
      "delete recovers chmod-locked subdirectories"
    ).resolves.toBeUndefined();
    expect(await missing(host.directory), "deleted locked installation").toBe(
      true
    );

    const symHost = await installationHost();
    const outside = path.join(symHost.base, "outside-backups");
    await mkdir(outside, { recursive: true });
    await symHost.files.prepare({
      installationId: filesInstallation,
      persistence: "installation",
    });
    await symlink(outside, path.join(symHost.root, ".backups"));
    await expect(
      symHost.files.backup(filesInstallation),
      "symlinked .backups rejected before mkdir"
    ).rejects.toThrow("not a real directory");
    expect(
      await readdir(outside),
      "no directory created inside symlinked .backups target"
    ).toEqual([]);

    const raceHost = await installationHost();
    const idA = installationIdSchema.parse("inst_backup_a");
    const idB = installationIdSchema.parse("inst_backup_b");
    await raceHost.files.prepare({
      installationId: idA,
      persistence: "installation",
    });
    await raceHost.files.prepare({
      installationId: idB,
      persistence: "installation",
    });
    await expect(
      Promise.all([raceHost.files.backup(idA), raceHost.files.backup(idB)]),
      "simultaneous first backups tolerate EEXIST on shared .backups dir"
    ).resolves.toEqual([undefined, undefined]);
  });
});
