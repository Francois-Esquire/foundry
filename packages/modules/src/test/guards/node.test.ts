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
import { MODULE_CONTENT_MANIFEST_PATH, moduleIdSchema } from "@foundry/modules";
import {
  createModuleCheckouts,
  createModuleSelectedCheckouts,
  ModuleInstallationFilesError,
} from "@foundry/modules/node";
import { buildModuleSdkPack } from "@foundry/modules/sdk";
import {
  MODULE_TEMPLATE_COMPOSER_VERSION,
  upgradeModuleWorkspaceSource,
} from "@foundry/modules/template";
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
import {
  composeReactWorkspace,
  DATABASE_INDEX_PATH,
  exchangeHeartbeats,
  fileOf,
  generationNineWorkspace,
  generationSixBunApiWorkspace,
  heartbeatTranscript,
  inlineProgramGateway,
  jsonOf,
  LEGACY_ESLINT_CONFIG,
  linesAround,
  NOTES_MIGRATION_PATH,
  SERVER_PATH,
  type WorkspaceFiles,
  withProvenanceFormat,
} from "../helpers/template-workspace";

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
});

describe("template", () => {
  const INLINE_SCHEMA_DATABASE_INDEX = `import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "./schema";

const configuredPath =
  process.env.FOUNDRY_MODULE_DATA_PATH;
const path =
  configuredPath ??
  fileURLToPath(new URL("../.data/data.sqlite", import.meta.url));
mkdirSync(dirname(path), { recursive: true });
function openDatabase(): Database {
  const client = new Database(path);
  client.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
  return client;
}

let client: Database;
try {
  client = openDatabase();
} catch (error) {
  const corrupt =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "SQLITE_CORRUPT";
  if (configuredPath !== undefined || !corrupt) throw error;
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(path + suffix, { force: true });
  }
  client = openDatabase();
}

export const db = drizzle({ client, schema });
`;
  const INLINE_SCHEMA_NOTES_MIGRATION = `CREATE TABLE \`notes\` (
  \`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  \`body\` text NOT NULL
);
`;
  const LEGACY_GATEWAY = `const gatewayModes = new WeakMap<object, "development" | "runtime">();
Bun.serve({
  websocket: {
    message(socket, message) {
      if (typeof message !== "string") {
        socket.close(1003, "Gateway accepts JSON text frames");
        return;
      }
      try {
        const frame: unknown = JSON.parse(message);
        if (
          typeof frame !== "object" || frame === null || Array.isArray(frame) ||
          (frame as { kind?: unknown }).kind !== "hello" ||
          (frame as { protocol?: unknown }).protocol !== 1 ||
          ((frame as { mode?: unknown }).mode !== "development" &&
            (frame as { mode?: unknown }).mode !== "runtime")
        ) {
          socket.close(1002, "Gateway hello is invalid");
          return;
        }
        const mode = (frame as { readonly mode: "development" | "runtime" }).mode;
        gatewayModes.set(socket, mode);
        socket.send(JSON.stringify({ kind: "ready", protocol: 1, mode }));
      } catch {
        socket.close(1007, "Gateway frame is not JSON");
      }
    },
    close(socket) { gatewayModes.delete(socket); },
  },
});
`;
  const RESOLVED_TARGET =
    "    const target = new URL(url.pathname + url.search, developmentAppOrigin);\n";
  const ASSIGNED_TARGET_LINE =
    "    const target = new URL(developmentAppOrigin);";
  const SERVER_PACKAGE_PATH = "packages/server/package.json";
  const PLAIN_BUILD = "bun build src/index.ts --outdir dist --target bun";

  const serverBuild = (files: WorkspaceFiles) =>
    jsonOf<{ scripts: Record<string, string> }>(files, SERVER_PACKAGE_PATH)
      .scripts.build;

  const withPlainServerBuild = (files: WorkspaceFiles) => {
    const server = jsonOf<{ scripts: Record<string, string> }>(
      files,
      SERVER_PACKAGE_PATH
    );
    server.scripts.build = PLAIN_BUILD;
    return {
      ...files,
      [SERVER_PACKAGE_PATH]: `${JSON.stringify(server, null, 2)}\n`,
    };
  };

  it("keeps the development proxy on its origin for paths starting with two slashes", async () => {
    const { files } = await composeReactWorkspace();
    const current = fileOf(files, SERVER_PATH);
    const assigned = linesAround(current, ASSIGNED_TARGET_LINE, 2, 2);
    expect(current).not.toContain("new URL(url.pathname + url.search");
    const upgradeServer = (server: string) =>
      upgradeModuleWorkspaceSource({ ...files, [SERVER_PATH]: server })[
        SERVER_PATH
      ];

    const resolved = current.replace(assigned, RESOLVED_TARGET);
    expect(resolved).toContain("new URL(url.pathname + url.search");
    const wrapped = current.replace(
      assigned,
      `    const target = new URL(
      url.pathname +
        url.search,
      developmentAppOrigin,
    );
`
    );
    expect(wrapped).toContain("const target = new URL(\n");
    const twice = current.replace(
      assigned,
      `${RESOLVED_TARGET}${RESOLVED_TARGET}`
    );

    expect(upgradeServer(resolved)).toBe(current);
    expect(upgradeServer(wrapped)).toBe(current);
    expect(upgradeServer(twice)).toBe(
      current.replace(assigned, `${assigned}${assigned}`)
    );
  });

  it("upgrades version 9 development routing without changing application source", async () => {
    const { files } = await composeReactWorkspace();
    const legacy = generationNineWorkspace(files);

    const upgraded = upgradeModuleWorkspaceSource(legacy);

    expect(upgraded["package.json"]).not.toContain("@parcel/watcher");
    expect(upgraded["package.json"]).not.toContain("typescript-eslint");
    expect(upgraded["packages/server/scripts/watch.ts"]).toBeUndefined();
    expect(upgraded["package.json"]).toContain('"build": "turbo run build"');
    expect(upgraded["package.json"]).toContain('"typescript": "7.1.0-beta"');
    expect(upgraded["package.json"]).toContain('"oxlint": "1.94.0"');
    expect(upgraded["turbo.json"]).toContain('"persistent": true');
    expect(upgraded["eslint.config.js"]).toBeUndefined();
    expect(upgraded[".oxlintrc.json"]).toContain('"**/.tmp/**"');
    expect(upgraded[".foundry/scripts/watch-build.ts"]).toBeUndefined();
    expect(upgraded["packages/server/package.json"]).toContain(
      '"dev": "bun --watch src/index.ts"'
    );
    expect(upgraded["packages/app/package.json"]).toContain(
      '"dev": "bunx vite --host 0.0.0.0"'
    );
    expect(upgraded[".foundry/provenance.json"]).toContain(
      `"format": "${MODULE_TEMPLATE_COMPOSER_VERSION}"`
    );
    expect(upgraded["packages/server/src/index.ts"]).toContain(
      "return serveApplication(request)"
    );
    expect(upgraded["packages/database/src/index.ts"]).toContain(
      'fileURLToPath(new URL("../.data/data.sqlite", import.meta.url))'
    );
    expect(upgraded["packages/app/src/App.tsx"]).toBe(
      legacy["packages/app/src/App.tsx"]
    );
  });

  it("repairs legacy release paths and restores the pinned SDK", async () => {
    const sdk = await buildModuleSdkPack();
    const { files } = await composeReactWorkspace(sdk);
    const damaged: Record<string, string> = {
      ...files,
      "foundry.module.json": fileOf(files, "foundry.module.json").replace(
        "outputs/packages/server/dist/index.js",
        "outputs/program/index.js"
      ),
    };
    for (const filePath of Object.keys(damaged)) {
      if (filePath.startsWith("packages/module-sdk/dist/")) {
        Reflect.deleteProperty(damaged, filePath);
      }
    }

    const upgraded = upgradeModuleWorkspaceSource(damaged, sdk);

    expect(upgraded["foundry.module.json"]).toContain(
      '"entry": "outputs/packages/server/dist/index.js"'
    );
    expect(upgraded["packages/module-sdk/dist/index.js"]).toBe(
      sdk.files["dist/index.js"]
    );
    expect(upgraded["packages/module-sdk/dist/generate.js"]).toBe(
      sdk.files["dist/generate.js"]
    );
    expect(upgradeModuleWorkspaceSource(upgraded, sdk)).toBe(upgraded);
  });

  it("upgrades a byte-identical inline-schema database package and leaves an authored one alone", async () => {
    const { files } = await composeReactWorkspace();
    const previous = {
      ...files,
      [DATABASE_INDEX_PATH]: INLINE_SCHEMA_DATABASE_INDEX,
      [NOTES_MIGRATION_PATH]: INLINE_SCHEMA_NOTES_MIGRATION,
    };

    const upgraded = upgradeModuleWorkspaceSource(previous);
    expect(upgraded[DATABASE_INDEX_PATH]).toBe(files[DATABASE_INDEX_PATH]);
    expect(upgraded[NOTES_MIGRATION_PATH]).toBe(files[NOTES_MIGRATION_PATH]);
    expect(upgradeModuleWorkspaceSource(upgraded)).toBe(upgraded);

    const authoredIndex = `${INLINE_SCHEMA_DATABASE_INDEX}\nexport const authored = true;\n`;
    const authored = upgradeModuleWorkspaceSource({
      ...previous,
      [DATABASE_INDEX_PATH]: authoredIndex,
    });
    expect(authored[DATABASE_INDEX_PATH]).toBe(authoredIndex);
    expect(authored[NOTES_MIGRATION_PATH]).toBe(INLINE_SCHEMA_NOTES_MIGRATION);

    const authoredMigration = INLINE_SCHEMA_NOTES_MIGRATION.replace(
      "`body` text NOT NULL",
      "`body` text NOT NULL,\n  `pinned` integer"
    );
    const keptIndex = upgradeModuleWorkspaceSource({
      ...previous,
      [NOTES_MIGRATION_PATH]: authoredMigration,
    });
    expect(keptIndex[DATABASE_INDEX_PATH]).toBe(INLINE_SCHEMA_DATABASE_INDEX);
    expect(keptIndex[NOTES_MIGRATION_PATH]).toBe(authoredMigration);
  });

  it("copies migrations into the server build only when the workspace has a journal", async () => {
    const { files } = await composeReactWorkspace();

    expect(
      serverBuild(upgradeModuleWorkspaceSource(withPlainServerBuild(files)))
    ).toContain("cp -R ../database/drizzle dist/drizzle");

    const withoutJournal = Object.fromEntries(
      Object.entries(withPlainServerBuild(files)).filter(
        ([filePath]) => !filePath.startsWith("packages/database/drizzle/")
      )
    );
    expect(serverBuild(upgradeModuleWorkspaceSource(withoutJournal))).toBe(
      PLAIN_BUILD
    );
  });

  it("keeps authored GraphQL documents and client across upgrades", async () => {
    const { files } = await composeReactWorkspace();
    const documentsPath = "packages/app/src/module.graphql";
    const clientPath = "packages/app/src/module-client.ts";
    const documents = `${fileOf(files, documentsPath)}\nquery Authored { __typename }\n`;
    const client = `${fileOf(files, clientPath)}export const authored = true;\n`;

    const upgraded = upgradeModuleWorkspaceSource({
      ...files,
      [clientPath]: client,
      [documentsPath]: documents,
    });

    expect(upgraded[documentsPath]).toBe(documents);
    expect(upgraded[clientPath]).toBe(client);

    const legacy = upgradeModuleWorkspaceSource({
      ...files,
      [clientPath]: fileOf(files, clientPath).replace(
        '"../generated/client/graphql"',
        '"../../../.foundry/generated/client/graphql"'
      ),
    });
    expect(legacy[clientPath]).toBe(files[clientPath]);
  });

  it("repairs required Turbo wiring after a current workspace drifts", async () => {
    const { files } = await composeReactWorkspace();
    const drifted = {
      ...files,
      "turbo.json": `${JSON.stringify(
        {
          $schema: "https://turbo.build/schema.json",
          tasks: {
            build: { dependsOn: ["^build"], outputs: ["dist/**"] },
            custom: { cache: false },
            dev: { cache: false, persistent: true },
          },
          ui: "stream",
        },
        null,
        2
      )}\n`,
    };

    const upgraded = upgradeModuleWorkspaceSource(drifted);
    const turbo = jsonOf<{
      globalEnv?: string[];
      tasks?: Record<string, { dependsOn?: string[]; cache?: boolean }>;
    }>(upgraded, "turbo.json");
    expect(turbo.tasks?.generate).toBeDefined();
    expect(turbo.tasks?.build?.dependsOn).toEqual(["generate", "^build"]);
    expect(turbo.tasks?.typecheck).toBeDefined();
    expect(turbo.tasks?.custom).toEqual({ cache: false });
    expect(turbo.globalEnv).toContain("FOUNDRY_MODULE_DATA_PATH");
    expect(turbo.globalEnv).toContain("FOUNDRY_FILES_PATH");
    expect(upgradeModuleWorkspaceSource(upgraded)).toBe(upgraded);
  });

  it("repairs an existing hello-only Program so it answers heartbeats without changing application source", async () => {
    const { files } = await composeReactWorkspace();
    const source: Record<string, string> = {
      ...files,
      [SERVER_PATH]: `const applicationMarker = "preserve me";\n${LEGACY_GATEWAY}`,
    };

    const upgraded = upgradeModuleWorkspaceSource(source);
    const server = fileOf(upgraded, SERVER_PATH);
    const { bound, unbound } = exchangeHeartbeats(
      inlineProgramGateway(server, "const gatewayModes ="),
      "runtime"
    );

    expect(bound.sent).toEqual(heartbeatTranscript("runtime"));
    expect(bound.closes).toEqual([]);
    expect(unbound.sent).toEqual([]);
    expect(unbound.closes).toEqual([
      { code: 1002, reason: "Gateway hello is invalid" },
    ]);
    expect(server).toContain('const applicationMarker = "preserve me";');
    expect(upgraded["packages/app/src/App.tsx"]).toBe(
      source["packages/app/src/App.tsx"]
    );
    expect(upgradeModuleWorkspaceSource(upgraded)).toBe(upgraded);
  });

  it("upgrades generation 6 orchestration without rewriting a Bun API application", () => {
    const legacy = generationSixBunApiWorkspace();

    const upgraded = upgradeModuleWorkspaceSource(legacy);

    expect(upgraded["packages/app/index.ts"]).toBe(
      legacy["packages/app/index.ts"]
    );
    expect(upgraded["packages/app/src/App.tsx"]).toBeUndefined();
    expect(upgraded["packages/app/package.json"]).toContain(
      '"dev": "bunx vite --host 0.0.0.0"'
    );
    expect(upgraded["packages/app/package.json"]).toContain(
      '"build": "bunx vite build"'
    );
    expect(upgraded["package.json"]).toContain("@types/react");
    expect(upgraded["package.json"]).toContain('"dev": "turbo run dev"');
    expect(upgraded["foundry.module.json"]).toContain('"Repaired Module"');
    expect(upgraded["turbo.json"]).toContain('"persistent": true');
    expect(upgraded[".foundry/provenance.json"]).toContain(
      `"format": "${MODULE_TEMPLATE_COMPOSER_VERSION}"`
    );
  });

  it("upgrades generation 13 TypeScript 6 and ESLint workspaces to TypeScript 7 and Oxlint while preserving authored linter configs and custom devDependencies", async () => {
    const { files } = await composeReactWorkspace();
    const rootPackage = jsonOf<{ devDependencies: Record<string, string> }>(
      files,
      "package.json"
    );
    rootPackage.devDependencies = {
      ...rootPackage.devDependencies,
      "@eslint/js": "^10.0.1",
      eslint: "^10.7.0",
      typescript: "^6.0.3",
      "typescript-eslint": "^8.62.1",
      vitest: "^5.1.1",
    };
    Reflect.deleteProperty(rootPackage.devDependencies, "oxlint");

    const sdkPackage = jsonOf<{ scripts: Record<string, string> }>(
      files,
      "packages/module-sdk/package.json"
    );
    sdkPackage.scripts.lint = "eslint src scripts";
    sdkPackage.scripts["lint:fix"] = "eslint src scripts --fix";

    const legacy: Record<string, string> = {
      ...withProvenanceFormat(files, 13),
      "eslint.config.js": LEGACY_ESLINT_CONFIG,
      "package.json": `${JSON.stringify(rootPackage, null, 2)}\n`,
      "packages/module-sdk/package.json": `${JSON.stringify(sdkPackage, null, 2)}\n`,
    };
    Reflect.deleteProperty(legacy, ".oxlintrc.json");

    const upgraded = upgradeModuleWorkspaceSource(legacy);
    expect(upgraded["eslint.config.js"]).toBeUndefined();
    expect(upgraded[".oxlintrc.json"]).toBe(files[".oxlintrc.json"]);
    expect(
      jsonOf<{ devDependencies: Record<string, string> }>(
        upgraded,
        "package.json"
      ).devDependencies
    ).toMatchObject({
      oxlint: "1.94.0",
      typescript: "7.1.0-beta",
      vitest: "^5.1.1",
    });
    expect(
      jsonOf<{ devDependencies: Record<string, string> }>(
        upgraded,
        "package.json"
      ).devDependencies["@eslint/js"]
    ).toBeUndefined();
    expect(
      jsonOf<{ devDependencies: Record<string, string> }>(
        upgraded,
        "package.json"
      ).devDependencies.eslint
    ).toBeUndefined();
    expect(
      jsonOf<{ devDependencies: Record<string, string> }>(
        upgraded,
        "package.json"
      ).devDependencies["typescript-eslint"]
    ).toBeUndefined();
    expect(
      jsonOf<{ scripts: Record<string, string> }>(
        upgraded,
        "packages/module-sdk/package.json"
      ).scripts
    ).toMatchObject({
      lint: "oxlint src scripts",
      "lint:fix": "oxlint src scripts --fix",
    });
    expect(upgradeModuleWorkspaceSource(upgraded)).toBe(upgraded);

    const authoredEslint = `${LEGACY_ESLINT_CONFIG}// custom rule\n`;
    expect(() =>
      upgradeModuleWorkspaceSource({
        ...legacy,
        "eslint.config.js": authoredEslint,
      })
    ).toThrow("Migrate the authored eslint.config.js to .oxlintrc.json");
    for (const extension of ["js", "mjs", "cjs", "ts", "mts", "cts"]) {
      for (const directory of ["", "packages/app/", "packages/extra/src/"]) {
        const configPath = `${directory}eslint.config.${extension}`;
        const withAuthoredConfig = { ...legacy, [configPath]: authoredEslint };
        if (directory === "" && extension !== "js") {
          Reflect.deleteProperty(withAuthoredConfig, "eslint.config.js");
        }
        expect(
          () => upgradeModuleWorkspaceSource(withAuthoredConfig),
          configPath
        ).toThrow(`Migrate the authored ${configPath} to .oxlintrc.json`);
      }
    }
    const extraPackagePath = "packages/extra/package.json";
    const extraScripts = { lint: "eslint src", "lint:fix": "eslint src --fix" };
    const withExtraPackage = {
      ...legacy,
      [extraPackagePath]: JSON.stringify({
        name: "extra",
        scripts: extraScripts,
      }),
    };
    expect(() => upgradeModuleWorkspaceSource(withExtraPackage)).toThrow(
      `${extraPackagePath} scripts.lint`
    );
    expect(() => upgradeModuleWorkspaceSource(withExtraPackage)).toThrow(
      `${extraPackagePath} scripts.lint:fix`
    );
    for (const lint of [
      "bunx eslint@10.7.0 src",
      "npm view eslint@10.7.0 version && npx eslint@10.7.0 src",
      "./node_modules/.bin/eslint src",
      "npx --yes eslint@latest src",
      "bunx --bun eslint@10.7.0 src",
      "npx eslint@latest src",
      'bunx "eslint@^10.7.0" src --fix',
    ]) {
      expect(() =>
        upgradeModuleWorkspaceSource({
          ...legacy,
          [extraPackagePath]: JSON.stringify({
            name: "extra",
            scripts: { lint },
          }),
        })
      ).toThrow(`${extraPackagePath} scripts.lint`);
    }
    const migratedExtraScripts = {
      "eslint-info": "echo eslint && npm info eslint@latest",
      "eslint-version": "npm view eslint@10.7.0 version",
      lint: "oxlint src",
      "lint:fix": "oxlint src --fix",
    };
    const migratedExtra = upgradeModuleWorkspaceSource({
      ...withExtraPackage,
      [extraPackagePath]: JSON.stringify({
        name: "extra",
        scripts: migratedExtraScripts,
      }),
    });
    expect(
      jsonOf<{ scripts: typeof migratedExtraScripts }>(
        migratedExtra,
        extraPackagePath
      ).scripts
    ).toEqual(migratedExtraScripts);
    const authoredOxlint = `${JSON.stringify({ rules: { "no-console": "error" } }, null, 2)}\n`;
    const preservedPackageConfig = upgradeModuleWorkspaceSource({
      ...legacy,
      "packages/app/.oxlintrc.json": authoredOxlint,
      "packages/app/eslint.config.mjs": authoredEslint,
    });
    expect(preservedPackageConfig["packages/app/eslint.config.mjs"]).toBe(
      authoredEslint
    );
    expect(preservedPackageConfig["packages/app/.oxlintrc.json"]).toBe(
      authoredOxlint
    );
    const preserved = upgradeModuleWorkspaceSource({
      ...legacy,
      ".oxlintrc.json": authoredOxlint,
      "eslint.config.js": authoredEslint,
    });
    expect(preserved["eslint.config.js"]).toBe(authoredEslint);
    expect(preserved[".oxlintrc.json"]).toBe(authoredOxlint);
    expect(upgradeModuleWorkspaceSource(preserved)).toBe(preserved);
  });

  it("gives a composed workspace with no views a home view named after its package", () => {
    const upgraded = upgradeModuleWorkspaceSource({
      ".foundry/provenance.json": JSON.stringify({
        format: "foundry.module-template/4",
      }),
      "foundry.module.json": JSON.stringify({
        format: "foundry.module/1",
        views: {},
      }),
      "package.json": JSON.stringify({ name: "untitled-module" }),
    });

    expect(jsonOf(upgraded, "foundry.module.json")).toEqual({
      format: "foundry.module/1",
      views: { home: { path: "/", title: "untitled-module" } },
    });
  });
});
