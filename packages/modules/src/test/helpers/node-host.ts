import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ArtifactSubstrate } from "@foundry/artifacts";
import {
  createModuleVersions,
  ensureInstallation,
  type InstallationId,
  installationIdSchema,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type {
  ModuleGateway,
  ModuleGatewayClose,
} from "@foundry/modules/gateway";
import {
  createModuleInstallationFiles,
  type ModuleInstallationFiles,
} from "@foundry/modules/node";
import {
  createModuleProgramSupervisor,
  type ModuleProgramRuntimeAdapter,
} from "@foundry/modules/platform";
import { afterAll } from "vitest";

import { publishedModule } from "./published-module";

export const installationId = installationIdSchema.parse("installation-1");

const hostBases: string[] = [];
afterAll(async () => {
  await Promise.all(
    hostBases.map((directory) =>
      rm(directory, { force: true, recursive: true })
    )
  );
});

export async function temporaryDirectory(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  hostBases.push(directory);
  return directory;
}

export function mode(target: string) {
  return stat(target).then(
    // biome-ignore lint/suspicious/noBitwiseOperators: masks file permission bits
    (metadata) => metadata.mode & 0o777
  );
}

export function missing(target: string) {
  return stat(target).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === "ENOENT"
  );
}

export async function tree(root: string, relative = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(path.join(root, relative), {
    withFileTypes: true,
  })) {
    const next = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      found.push(`${next}/`, ...(await tree(root, next)));
    } else {
      found.push(next);
    }
  }
  return found.sort();
}

export async function contents(
  directory: string
): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const name of (await readdir(directory)).sort()) {
    result[name] = await readFile(path.join(directory, name), "utf8");
  }
  return result;
}

function snapshotDriver() {
  let failure: string | undefined;
  let gate: Promise<void> | undefined;
  let enter: (() => void) | undefined;
  return {
    failNext(message: string) {
      failure = message;
    },
    holdNext() {
      let release: () => void = () => undefined;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      return { entered, release };
    },
    async snapshot(source: string, destination: string) {
      const held = gate;
      const failing = failure;
      enter?.();
      enter = undefined;
      gate = undefined;
      failure = undefined;
      await held;
      if (failing !== undefined) {
        await writeFile(destination, "torn");
        throw new Error(failing);
      }
      await copyFile(source, destination);
    },
  };
}

export async function installationHost(
  options: { readonly quotaBytes?: number } = {}
) {
  const base = await temporaryDirectory("foundry-module-files-");
  const root = path.join(base, "files");
  const legacyRoot = path.join(base, "modules", "data");
  const driver = snapshotDriver();
  const files = createModuleInstallationFiles({
    legacyRoot,
    root,
    snapshotDatabase: driver.snapshot,
    ...(options.quotaBytes === undefined
      ? {}
      : { quotaBytes: options.quotaBytes }),
  });
  const legacy = path.join(
    legacyRoot,
    createHash("sha256").update(`installation:${installationId}`).digest("hex")
  );
  return {
    backups: path.join(root, ".backups", installationId),
    base,
    database: path.join(root, installationId, "data.sqlite"),
    directory: path.join(root, installationId),
    driver,
    ephemeral: path.join(root, ".ephemeral", installationId),
    files,
    legacy,
    legacyRoot,
    live: path.join(legacy, "live"),
    root,
  };
}

export const LEGACY_ENTRIES = {
  "data.sqlite": "main",
  "data.sqlite-shm": "shared memory",
  "data.sqlite-wal": "wal frames",
  "notes.txt": "arbitrary",
} as const;

export async function seedLegacy(live: string) {
  await mkdir(live, { recursive: true });
  for (const [name, text] of Object.entries(LEGACY_ENTRIES)) {
    await writeFile(path.join(live, name), text);
  }
  return { ...LEGACY_ENTRIES };
}

export function substitutedBytes(
  artifacts: Pick<ArtifactSubstrate, "getContent" | "readFile">,
  suffix: string
): Pick<ArtifactSubstrate, "getContent" | "readFile"> {
  return {
    getContent: (contentId) => artifacts.getContent(contentId),
    readFile: async (contentId, filePath) => {
      const file = await artifacts.readFile(contentId, filePath);
      return file === null || !filePath.endsWith(suffix)
        ? file
        : { ...file, blob: new TextEncoder().encode("substituted") };
    },
  };
}

class StoppableRuntime {
  readonly seen: string[][] = [];
  private failStop: string | undefined;

  readonly adapter: ModuleProgramRuntimeAdapter = {
    start: async (input) => {
      const run = this.seen.length + 1;
      const { hostPath } = input.files;
      if (hostPath === undefined) {
        throw new Error("Expected Node hostPath");
      }
      this.seen.push((await readdir(hostPath)).sort());
      await writeFile(path.join(hostPath, `run-${run}`), "");
      return {
        programOrigin: "http://program.test",
        runtimeInstanceId: runtimeInstanceIdSchema.parse(`runtime-${run}`),
        stop: () => {
          const failure = this.failStop;
          this.failStop = undefined;
          return failure === undefined
            ? Promise.resolve()
            : Promise.reject(new Error(failure));
        },
        transport: {} as never,
      };
    },
  };

  failNextStop(message: string) {
    this.failStop = message;
  }
}

const gateway = {
  connect: () =>
    Promise.resolve({
      close: () => Promise.resolve(),
      closed: new Promise<ModuleGatewayClose>(() => undefined),
      mode: "runtime",
      publishCatalogChange: () => Promise.resolve(),
    }),
} as unknown as ModuleGateway;

export async function supervisedHost(files: ModuleInstallationFiles) {
  const module = await publishedModule();
  const version = await module.publish("1.0.0");
  const runtime = new StoppableRuntime();
  const programs = createModuleProgramSupervisor({
    files,
    gateway,
    removeContainer: () => Promise.resolve(),
    runtime: runtime.adapter,
    stopRetainedContainer: () => Promise.resolve(),
    store: module.store,
    versions: createModuleVersions({
      artifacts: module.artifacts,
      store: module.store,
    }),
  });
  await ensureInstallation({
    installationId,
    now: 0,
    store: module.store,
    version,
  });
  const generation = async (id: InstallationId = installationId) =>
    (await module.store.getGatewayContext(id))?.installation.generation ?? -1;
  return { generation, programs, runtime };
}
