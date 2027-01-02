import type { Dirent } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { inspect } from "node:util";
import { blobFiles } from "@foundry/artifacts/node";
import { pruneOrphanBlobFiles } from "@foundry/artifacts/store/sqlite";
import { artifactBlobs } from "@foundry/artifacts/store/tables";
import { hasErrorCode, writeFileAtomic } from "@foundry/lib/node/atomic-file";
import { isNotNull } from "drizzle-orm";
import { refuseUnnamedWork } from "~/authoring/runtime";
import { asBusy } from "~/database/busy";
import type { MarblesDatabase, StoreDatabase } from "~/database/open";
import { openHostDatabase } from "~/database/open";
import { WorkspaceRegistry } from "~/database/workspaces";
import type { Engine } from "~/lib/engine";
import type { RollResult } from "~/model/connection";
import { artifactBlobsPath, defaultWorkspacesDir } from "~/paths";
import { isInsideDir } from "~/storage/workspace";
import type { GenerationHost, StagedWorkspace } from "~/workspace/host";
import { stageWorkspace } from "~/workspace/host";
import { findWorkspace } from "~/workspace/open";
import { DEFAULT_SOURCE } from "~/workspace/source";

export interface WorkspaceRegistration {
  readonly config: string | null;
  readonly cwd?: string;
  readonly root: string;
}

export interface QualifiedName {
  readonly name: string;
  readonly workspace: string;
}

export type WorkspaceLoad =
  | {
      readonly files: readonly string[];
      readonly id: string;
      readonly loaded: true;
      readonly root: string;
    }
  | {
      readonly error: WorkspaceLoadError;
      readonly loaded: false;
      readonly root: string;
    };

class WorkspaceLoadError extends Error {
  override readonly name = "WorkspaceLoadError";
  readonly root: string;

  constructor(root: string, { cause }: { readonly cause: unknown }) {
    super(
      `the workspace at ${root} did not load: ${cause instanceof Error ? cause.message : inspect(cause)}`,
      { cause }
    );
    this.root = root;
  }
}

export interface StagedWorkspaces {
  abandon(): Promise<void>;
  readonly loads: readonly WorkspaceLoad[];
  start(allowed?: ReadonlySet<string>): Promise<readonly WorkspaceLoad[]>;
}

export interface HostedWorkspacesOptions {
  readonly artifacts: string;
  readonly askable?: boolean;
  readonly daemonOwned?: boolean;
  readonly marblesDir: string;
  readonly prepare?: (engine: Engine) => void;
  readonly print?: (root: string, line: string) => void;
  readonly read?: (root: string, file: string) => void;
  readonly spawned?: string;
  readonly workspacesDir?: string;
}

interface Found {
  readonly args: {
    readonly artifacts: string;
    readonly config: string;
    readonly directory: string;
    readonly marblesDir: string;
    readonly workspacesDir: string;
  };
  readonly found: ReturnType<typeof findWorkspace>;
  readonly root: string;
}

const STARTUP_ORPHAN_GRACE_MS = 60_000;
const LEGACY_BLOB_NAME = /^[a-f0-9-]+$/;
const BLOB_OWNER_FILE = ".owner";

async function canonicalizeExistingPath(
  filePath: string
): Promise<string | null> {
  try {
    return await realpath(filePath);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
      return null;
    }
    throw error;
  }
}

async function moveLegacyBlobFile(
  source: string,
  destination: string
): Promise<void> {
  try {
    await link(source, destination);
    await unlink(source);
  } catch (error) {
    if (hasErrorCode(error, "EEXIST") || hasErrorCode(error, "ENOENT")) {
      return;
    }
    if (hasErrorCode(error, "EXDEV") || hasErrorCode(error, "EPERM")) {
      if ((await canonicalizeExistingPath(destination)) === null) {
        await rename(source, destination);
      }
      return;
    }
    throw error;
  }
}

async function removeEmptyDirectory(directory: string): Promise<void> {
  try {
    if ((await lstat(directory)).isSymbolicLink()) {
      return;
    }
    await rmdir(directory);
  } catch (error) {
    if (
      hasErrorCode(error, "ENOENT") ||
      hasErrorCode(error, "ENOTDIR") ||
      hasErrorCode(error, "ENOTEMPTY") ||
      hasErrorCode(error, "EEXIST")
    ) {
      return;
    }
    throw error;
  }
}

async function readDirectoryEntries(
  directory: string
): Promise<Dirent[] | null> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
      return null;
    }
    throw error;
  }
}

async function migrateScopeBlobs(
  scopeDir: string,
  targetBlobsDir: string
): Promise<void> {
  const legacyBlobsDir = join(scopeDir, "blobs");
  const legacyEntries = await readDirectoryEntries(legacyBlobsDir);
  if (legacyEntries === null) {
    return;
  }
  const filesToMove = legacyEntries.filter(
    (entry) => entry.isFile() && LEGACY_BLOB_NAME.test(entry.name)
  );
  if (filesToMove.length > 0) {
    await mkdir(targetBlobsDir, { recursive: true });
    for (const entry of filesToMove) {
      await moveLegacyBlobFile(
        join(legacyBlobsDir, entry.name),
        join(targetBlobsDir, entry.name)
      );
    }
  }
  await removeEmptyDirectory(legacyBlobsDir);
  await removeEmptyDirectory(scopeDir);
}

async function isDirectoryTarget(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (
      hasErrorCode(error, "ENOENT") ||
      hasErrorCode(error, "ENOTDIR") ||
      hasErrorCode(error, "ELOOP")
    ) {
      return false;
    }
    throw error;
  }
}

async function migrateLegacyArtifactBlobs(artifactsDir: string): Promise<void> {
  const root = resolve(artifactsDir);
  const children = await readDirectoryEntries(root);
  if (children === null) {
    return;
  }
  const targetBlobsDir = artifactBlobsPath(root);
  for (const child of children) {
    if (child.name === "blobs") {
      continue;
    }
    const scopeDir = join(root, child.name);
    if (
      child.isDirectory() ||
      (child.isSymbolicLink() && (await isDirectoryTarget(scopeDir)))
    ) {
      await migrateScopeBlobs(scopeDir, targetBlobsDir);
    }
  }
}

async function databaseOwnsBlobFiles(
  database: StoreDatabase,
  entries: readonly Dirent[]
): Promise<boolean> {
  const diskFiles = new Set(
    entries.flatMap((entry) =>
      entry.isFile() && LEGACY_BLOB_NAME.test(entry.name) ? [entry.name] : []
    )
  );
  if (diskFiles.size === 0) {
    return true;
  }
  const rows = await database
    .select({ path: artifactBlobs.path })
    .from(artifactBlobs)
    .where(isNotNull(artifactBlobs.path));
  return rows.some((row) => row.path !== null && diskFiles.has(row.path));
}

async function canPruneArtifactBlobs(
  blobsDir: string,
  dbPath: string,
  database: StoreDatabase
): Promise<boolean> {
  const resolvedBlobs = await canonicalizeExistingPath(blobsDir);
  if (resolvedBlobs === null) {
    return false;
  }
  const ownerDb = (await canonicalizeExistingPath(dbPath)) ?? resolve(dbPath);
  const ownerPath = join(resolvedBlobs, BLOB_OWNER_FILE);
  let recorded: string | undefined;
  try {
    recorded = (await readFile(ownerPath, "utf8")).trim();
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw error;
    }
  }
  if (recorded === undefined || recorded.length === 0) {
    const entries = (await readDirectoryEntries(resolvedBlobs)) ?? [];
    if (!(await databaseOwnsBlobFiles(database, entries))) {
      return false;
    }
    await writeFileAtomic(ownerPath, ownerDb, { mode: 0o600 });
    return true;
  }
  const recordedCanonical = await canonicalizeExistingPath(recorded);
  if (recordedCanonical === ownerDb) {
    return true;
  }
  if (recordedCanonical === null) {
    await writeFileAtomic(ownerPath, ownerDb, { mode: 0o600 });
    return true;
  }
  return false;
}

export class HostedWorkspaces {
  readonly #database: MarblesDatabase;
  readonly #hosts = new Map<string, GenerationHost>();
  readonly #pending = new Map<string, Promise<GenerationHost>>();
  readonly #registry: WorkspaceRegistry;
  readonly #unregistering = new Map<
    string,
    { readonly done: Promise<boolean>; readonly unhost: boolean }
  >();
  readonly #options: HostedWorkspacesOptions;
  readonly #workspacesDir: string;
  readonly #inFlight = new Set<Promise<unknown>>();
  #phase: "open" | "closed" = "open";
  #closing: Promise<void> | undefined;

  private constructor(
    options: HostedWorkspacesOptions,
    database: MarblesDatabase
  ) {
    this.#options = options;
    this.#workspacesDir =
      options.workspacesDir ?? defaultWorkspacesDir(options.marblesDir);
    this.#database = database;
    this.#registry = new WorkspaceRegistry({
      acceptWorkspace: (workspaceId) =>
        isInsideDir(this.#workspacesDir, workspaceId),
      database: database.database,
    });
  }

  static async open(
    options: HostedWorkspacesOptions
  ): Promise<HostedWorkspaces> {
    const database = await openHostDatabase(
      options.marblesDir,
      options.daemonOwned === true ? { daemonOwned: true } : undefined
    );
    try {
      await migrateLegacyArtifactBlobs(options.artifacts);
      const blobsDir = artifactBlobsPath(options.artifacts);
      if (
        await canPruneArtifactBlobs(blobsDir, database.file, database.database)
      ) {
        await asBusy(() =>
          pruneOrphanBlobFiles({
            database: database.database,
            files: blobFiles(blobsDir),
            orphanGraceMs: STARTUP_ORPHAN_GRACE_MS,
          })
        );
      }
    } catch (error) {
      database.close();
      throw error;
    }
    refuseUnnamedWork();
    return new HostedWorkspaces(options, database);
  }

  get database(): StoreDatabase {
    return this.#database.database;
  }

  get registry(): WorkspaceRegistry {
    return this.#registry;
  }

  register(
    registration: WorkspaceRegistration,
    options?: { readonly markHosted?: boolean }
  ): Promise<GenerationHost> {
    let found: Found;
    try {
      found = this.#find(registration);
    } catch (error) {
      return Promise.reject(error);
    }
    const { id } = found.found.workspace;
    const hosting = this.#hosts.get(id);
    if (hosting !== undefined) {
      return Promise.resolve(hosting);
    }
    const pending = this.#pending.get(id);
    if (pending !== undefined) {
      return pending;
    }
    const markHosted = options?.markHosted ?? true;
    const registering = this.#afterUnregister(id)
      .then(() => this.#stage(registration, found, markHosted))
      .then((staged) => this.#start(staged, found.root))
      .finally(() => {
        this.#pending.delete(id);
      });
    this.#pending.set(id, registering);
    return registering;
  }

  #find(registration: WorkspaceRegistration): Found {
    const root = resolve(registration.root);
    const source = registration.config ?? join(root, DEFAULT_SOURCE);
    const args = {
      artifacts: this.#options.artifacts,
      config: source,
      directory: root,
      marblesDir: this.#options.marblesDir,
      workspacesDir: this.#workspacesDir,
    };
    try {
      if (this.#phase === "closed") {
        throw new Error("these hosted workspaces are closed");
      }
      const found = findWorkspace(args);
      if (registration.config !== null && found.config === null) {
        throw new Error(
          `its registered source ${found.configPath} is gone; restore it, or unregister the workspace`
        );
      }
      return { args, found, root };
    } catch (error) {
      throw new WorkspaceLoadError(root, { cause: error });
    }
  }

  async #stage(
    registration: WorkspaceRegistration,
    { args, found, root }: Found,
    markHosted = true
  ): Promise<StagedWorkspace> {
    let host: GenerationHost | undefined;
    try {
      if (markHosted) {
        await this.#registry.touch(found.workspace, found.config, {
          ...(registration.cwd === undefined ? {} : { cwd: registration.cwd }),
          hosted: true,
        });
      }
      const staged = await stageWorkspace({
        artifacts: args.artifacts,
        ...(this.#options.askable === undefined
          ? {}
          : { askable: this.#options.askable }),
        ...(registration.cwd === undefined ? {} : { cwd: registration.cwd }),
        database: this.#database,
        directory: root,
        marblesDir: args.marblesDir,
        onClose: (closing) => {
          if (host !== undefined && this.#hosts.get(host.id) === host) {
            this.#hosts.delete(host.id);
          }
          this.#track(closing);
        },
        ...(this.#options.prepare === undefined
          ? {}
          : { prepare: this.#options.prepare }),
        print: (line) => this.#options.print?.(root, line),
        read: (file) => this.#options.read?.(root, file),
        source: found.configPath,
        ...(this.#options.spawned === undefined
          ? {}
          : { spawned: this.#options.spawned }),
        workspacesDir: args.workspacesDir,
      });
      return {
        ...staged,
        start: async () => {
          host = await staged.start();
          return host;
        },
      };
    } catch (error) {
      throw new WorkspaceLoadError(root, { cause: error });
    }
  }

  async #start(staged: StagedWorkspace, root: string): Promise<GenerationHost> {
    if (this.#phase === "closed") {
      await staged.abandon();
      throw new WorkspaceLoadError(root, {
        cause: new Error("these hosted workspaces closed while it loaded"),
      });
    }
    let host: GenerationHost;
    try {
      host = await staged.start();
    } catch (error) {
      throw new WorkspaceLoadError(root, { cause: error });
    }
    if (this.#closed()) {
      await host.close();
      throw new WorkspaceLoadError(root, {
        cause: new Error("these hosted workspaces closed while it loaded"),
      });
    }
    this.#hosts.set(host.id, host);
    return host;
  }

  stageRegistered(): Promise<StagedWorkspaces> {
    return this.#track(this.#stageRegistered());
  }

  async #stageRegistered(): Promise<StagedWorkspaces> {
    const staged: {
      readonly root: string;
      readonly staged: StagedWorkspace;
    }[] = [];
    const loads: WorkspaceLoad[] = [];
    for (const registration of await this.#registered()) {
      try {
        const found = this.#find(registration);
        const workspace = await this.#stage(registration, found, false);
        staged.push({ root: found.root, staged: workspace });
        loads.push({
          files: workspace.files,
          id: workspace.id,
          loaded: true,
          root: found.root,
        });
      } catch (error) {
        if (!(error instanceof WorkspaceLoadError)) {
          await Promise.allSettled(staged.map((each) => each.staged.abandon()));
          throw error;
        }
        loads.push({ error, loaded: false, root: error.root });
      }
    }
    if (this.#closed()) {
      await Promise.allSettled(staged.map((each) => each.staged.abandon()));
      throw new Error("these hosted workspaces closed while they loaded");
    }
    let used = false;
    const once = (): void => {
      if (used) {
        throw new Error(
          "these staged workspaces were started or abandoned already"
        );
      }
      used = true;
    };
    return {
      abandon: () =>
        this.#track(
          (async () => {
            once();
            await Promise.allSettled(
              staged.map((each) => each.staged.abandon())
            );
          })()
        ),
      loads,
      start: (allowed?: ReadonlySet<string>) =>
        this.#track(
          (async () => {
            once();
            const started: WorkspaceLoad[] = [];
            for (const each of staged) {
              if (allowed !== undefined && !allowed.has(each.staged.id)) {
                await each.staged.abandon().catch(() => undefined);
                continue;
              }
              try {
                const host = await this.#start(each.staged, each.root);
                started.push({
                  files: host.files,
                  id: host.id,
                  loaded: true,
                  root: host.root,
                });
              } catch (error) {
                if (!(error instanceof WorkspaceLoadError)) {
                  throw error;
                }
                started.push({ error, loaded: false, root: error.root });
              }
            }
            return started;
          })()
        ),
    };
  }

  async #registered(): Promise<readonly WorkspaceRegistration[]> {
    if (this.#phase === "closed") {
      throw new Error("these hosted workspaces are closed");
    }
    const records = await this.#track(this.#registry.list());
    return records.filter((record) => record.hosted);
  }

  #closed(): boolean {
    return this.#phase === "closed";
  }

  async load(
    registrations: readonly WorkspaceRegistration[]
  ): Promise<readonly WorkspaceLoad[]> {
    const loads: WorkspaceLoad[] = [];
    for (const registration of registrations) {
      try {
        const { files, id, root } = await this.register(registration);
        loads.push({ files, id, loaded: true, root });
      } catch (error) {
        if (!(error instanceof WorkspaceLoadError)) {
          throw error;
        }
        loads.push({ error, loaded: false, root: error.root });
      }
    }
    return loads;
  }

  async loadRegistered(): Promise<readonly WorkspaceLoad[]> {
    return await this.load(await this.#registered());
  }

  unregister(
    id: string,
    options?: { readonly unhost?: boolean }
  ): Promise<boolean> {
    if (this.#phase === "closed") {
      return Promise.reject(new Error("these hosted workspaces are closed"));
    }
    const unhost = options?.unhost ?? true;
    const underway = this.#unregistering.get(id);
    if (
      underway !== undefined &&
      !this.#pending.has(id) &&
      (underway.unhost || !unhost)
    ) {
      return underway.done;
    }
    const unregistering = this.#track(this.#unregister(id, unhost));
    const entry = { done: unregistering, unhost };
    this.#unregistering.set(id, entry);
    const forget = () => {
      if (this.#unregistering.get(id) === entry) {
        this.#unregistering.delete(id);
      }
    };
    unregistering.then(forget, forget);
    return unregistering;
  }

  async #afterUnregister(id: string): Promise<void> {
    await this.#unregistering.get(id)?.done.catch(() => undefined);
  }

  async #unregister(id: string, unhost = true): Promise<boolean> {
    const pending = this.#pending.get(id);
    if (pending !== undefined) {
      await pending.catch(() => undefined);
    }
    const host = this.#hosts.get(id);
    this.#hosts.delete(id);
    await host?.close();
    if (!unhost) {
      return host !== undefined;
    }
    return await this.#registry.unhost(id);
  }

  #track<T>(work: Promise<T>): Promise<T> {
    this.#inFlight.add(work);
    const settled = () => {
      this.#inFlight.delete(work);
    };
    work.then(settled, settled);
    return work;
  }

  find(id: string): GenerationHost | undefined {
    return this.#hosts.get(id);
  }

  get(id: string): GenerationHost {
    const host = this.#hosts.get(id);
    if (host === undefined) {
      throw new Error(`no workspace "${id}" is hosted here`);
    }
    return host;
  }

  list(): readonly GenerationHost[] {
    return [...this.#hosts.values()];
  }

  definitions(): readonly QualifiedName[] {
    return this.list().flatMap((host) =>
      host.engine
        .definitions()
        .map(({ name }) => ({ name, workspace: host.id }))
    );
  }

  async triggers(): Promise<readonly QualifiedName[]> {
    const triggers = await Promise.all(
      this.list().map(async (host) =>
        (await host.engine.schedules()).map(({ key }) => ({
          name: key,
          workspace: host.id,
        }))
      )
    );
    return triggers.flat();
  }

  roll(target: QualifiedName, input?: unknown): Promise<RollResult> {
    return this.get(target.workspace).roll(target.name, input);
  }

  run<O = unknown>(target: QualifiedName, input?: unknown): Promise<O> {
    return this.get(target.workspace).engine.run<O>(target.name, input);
  }

  close(): Promise<void> {
    this.#closing ??= this.#shutDown();
    return this.#closing;
  }

  async #shutDown(): Promise<void> {
    this.#phase = "closed";
    await Promise.allSettled([...this.#pending.values()]);
    const hosts = this.list();
    this.#hosts.clear();
    const closed = await Promise.allSettled(hosts.map((host) => host.close()));
    while (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight]);
    }
    const errors = closed.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : []
    );
    try {
      this.#database.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to close every workspace");
    }
  }
}
