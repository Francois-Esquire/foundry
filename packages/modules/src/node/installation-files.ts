import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import {
  chmod,
  constants,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { KeyedQueue } from "@foundry/lib/keyed-queue";
import type { InstallationId } from "../domain";
import type {
  ModuleFilesPersistence,
  ModuleInstallationFiles,
} from "../platform/files";

export type {
  ModuleInstallationFiles,
  PreparedInstallationFiles,
} from "../platform/files";

interface NodePreparedInstallationFiles {
  readonly hostPath: string;
  readonly installationId: InstallationId;
}

export interface NodeModuleInstallationFiles extends ModuleInstallationFiles {
  prepare(input: {
    readonly installationId: InstallationId;
    readonly persistence: ModuleFilesPersistence;
    readonly signal?: AbortSignal;
  }): Promise<NodePreparedInstallationFiles>;
}

const DATABASE_FILE = "data.sqlite";
const DATABASE_SIDECARS = ["-wal", "-shm"] as const;
const BACKUP_FILE = "data.sqlite.bak";
const EMPTY_BACKUP_FILE = ".data.sqlite.backup-empty";
const BACKUPS_DIRECTORY = ".backups";
const EPHEMERAL_DIRECTORY = ".ephemeral";
const COPY_CHUNK_BYTES = 1024 * 1024;
const PRIVATE_FILE_MODE = 0o600;
const LEGACY_LIVE_DIRECTORY = "live";
const FILES_DIRECTORY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
export const DEFAULT_INSTALLATION_FILES_QUOTA_BYTES = 512 * 1024 * 1024;

export interface CreateModuleInstallationFilesOptions {
  readonly legacyRoot?: string;
  readonly quotaBytes?: number;
  readonly root: string;
  readonly snapshotDatabase: (
    source: string,
    destination: string
  ) => Promise<void>;
}

export class ModuleInstallationFilesError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ModuleInstallationFilesError";
  }
}

export function createModuleInstallationFiles(
  options: CreateModuleInstallationFilesOptions
): NodeModuleInstallationFiles {
  const root = path.resolve(options.root);
  const legacyRoot =
    options.legacyRoot === undefined
      ? undefined
      : path.resolve(options.legacyRoot);
  const quotaBytes =
    options.quotaBytes ?? DEFAULT_INSTALLATION_FILES_QUOTA_BYTES;
  if (!Number.isSafeInteger(quotaBytes) || quotaBytes <= 0) {
    throw new TypeError(
      "Installation files quota must be a positive safe integer"
    );
  }
  const backupsRoot = path.join(root, BACKUPS_DIRECTORY);
  const ephemeralRoot = path.join(root, EPHEMERAL_DIRECTORY);
  const turns = new KeyedQueue<InstallationId>();

  function directoryName(installationId: InstallationId): string {
    if (!FILES_DIRECTORY_NAME.test(installationId)) {
      throw new ModuleInstallationFilesError(
        `Installation id ${JSON.stringify(installationId)} cannot name a files directory`
      );
    }
    return installationId;
  }

  function directoryOf(installationId: InstallationId): string {
    return path.join(root, directoryName(installationId));
  }

  async function ensureDirectory(
    installationId: InstallationId
  ): Promise<string> {
    await mkdir(root, { mode: 0o700, recursive: true });
    await chmod(root, 0o700);
    const directory = directoryOf(installationId);
    const existing = await lstat(directory).catch(missingOnly);
    if (
      existing !== undefined &&
      (!existing.isDirectory() || existing.isSymbolicLink())
    ) {
      throw new ModuleInstallationFilesError(
        "Installation files directory is not a real directory"
      );
    }
    await mkdir(directory, { mode: 0o700, recursive: true });
    await chmod(directory, 0o700);
    return directory;
  }

  function backupDirectoryOf(installationId: InstallationId): string {
    return path.join(backupsRoot, directoryName(installationId));
  }

  async function ensureRealDirectory(directoryPath: string): Promise<void> {
    if ((await lstat(directoryPath).catch(missingOnly)) === undefined) {
      await mkdir(directoryPath, { mode: 0o700 }).catch((error: unknown) => {
        if (!hasErrorCode(error, "EEXIST")) {
          throw error;
        }
      });
    }
    await assertRealDirectory(directoryPath);
    await chmod(directoryPath, 0o700);
  }

  async function ensureBackupDirectory(
    installationId: InstallationId
  ): Promise<string> {
    await mkdir(root, { mode: 0o700, recursive: true });
    await chmod(root, 0o700);
    await ensureRealDirectory(backupsRoot);
    const directory = backupDirectoryOf(installationId);
    await ensureRealDirectory(directory);
    return directory;
  }

  async function existingBackupDirectory(
    installationId: InstallationId
  ): Promise<string | undefined> {
    const directory = backupDirectoryOf(installationId);
    if ((await lstat(backupsRoot).catch(missingOnly)) === undefined) {
      return;
    }
    await assertRealDirectory(backupsRoot);
    if ((await lstat(directory).catch(missingOnly)) === undefined) {
      return;
    }
    await assertRealDirectory(directory);
    return directory;
  }

  function ephemeralDirectoryOf(installationId: InstallationId): string {
    return path.join(ephemeralRoot, directoryName(installationId));
  }

  async function removeEphemeralDirectory(
    installationId: InstallationId
  ): Promise<boolean> {
    const directory = ephemeralDirectoryOf(installationId);
    if ((await lstat(ephemeralRoot).catch(missingOnly)) === undefined) {
      return false;
    }
    await assertRealDirectory(ephemeralRoot, "ephemeral files root");
    const metadata = await lstat(directory).catch(missingOnly);
    if (metadata === undefined) {
      return false;
    }
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new ModuleInstallationFilesError(
        "Ephemeral Installation files directory is not a real directory"
      );
    }
    await removeProgramTree(directory);
    return true;
  }

  async function createEphemeralDirectory(
    installationId: InstallationId
  ): Promise<string> {
    await mkdir(root, { mode: 0o700, recursive: true });
    await chmod(root, 0o700);
    await mkdir(ephemeralRoot, { mode: 0o700, recursive: true });
    await assertRealDirectory(ephemeralRoot, "ephemeral files root");
    await chmod(ephemeralRoot, 0o700);
    const directory = ephemeralDirectoryOf(installationId);
    await mkdir(directory, { mode: 0o700 });
    await chmod(directory, 0o700);
    return directory;
  }

  async function preparePersistent(
    installationId: InstallationId
  ): Promise<string> {
    const directory = await ensureDirectory(installationId);
    if (legacyRoot !== undefined) {
      await moveLegacyLiveDirectory(legacyRoot, installationId, directory);
    }
    await enforceQuota(
      [directory, await existingBackupDirectory(installationId)],
      quotaBytes
    );
    return directory;
  }

  const files: NodeModuleInstallationFiles = {
    backup: (installationId) =>
      turns.run(installationId, async () => {
        const directory = await ensureDirectory(installationId);
        if (legacyRoot !== undefined) {
          await moveLegacyLiveDirectory(legacyRoot, installationId, directory);
        }
        const backups = await ensureBackupDirectory(installationId);
        if (await holdsBackup(backups)) {
          return;
        }
        const database = path.join(directory, DATABASE_FILE);
        if (!(await hasSnapshotContent(database))) {
          await writeFile(path.join(backups, EMPTY_BACKUP_FILE), "", {
            flag: "wx",
            mode: PRIVATE_FILE_MODE,
          });
          return;
        }
        const temporary = path.join(
          backups,
          `${BACKUP_FILE}.${randomUUID()}.tmp`
        );
        try {
          await options.snapshotDatabase(database, temporary);
          await chmod(temporary, PRIVATE_FILE_MODE);
          await rename(temporary, path.join(backups, BACKUP_FILE));
        } finally {
          await rm(temporary, { force: true }).catch(() => undefined);
        }
        await enforceQuota([directory, backups], quotaBytes);
      }),

    delete: (installationId) =>
      turns.run(installationId, async () => {
        const directory = directoryOf(installationId);
        const metadata = await lstat(directory).catch(missingOnly);
        if (metadata !== undefined) {
          if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
            throw new ModuleInstallationFilesError(
              "Installation files deletion target is not a real directory"
            );
          }
          await removeProgramTree(directory);
        }
        const backups = await existingBackupDirectory(installationId);
        if (backups !== undefined) {
          await removeProgramTree(backups);
        }
        await removeEphemeralDirectory(installationId);
        if (legacyRoot !== undefined) {
          await rm(legacyDirectory(legacyRoot, installationId), {
            force: true,
            recursive: true,
          });
        }
      }),

    discardBackup: (installationId) =>
      turns.run(installationId, async () => {
        const backups = await existingBackupDirectory(installationId);
        if (backups === undefined) {
          return;
        }
        await rm(path.join(backups, BACKUP_FILE), { force: true });
        await rm(path.join(backups, EMPTY_BACKUP_FILE), { force: true });
      }),
    prepare: ({ installationId, persistence, signal }) =>
      turns.run(installationId, async () => {
        if (persistence !== "installation" && persistence !== "none") {
          throw new ModuleInstallationFilesError(
            `Installation files persistence ${JSON.stringify(persistence)} is not supported`
          );
        }
        signal?.throwIfAborted();
        await removeEphemeralDirectory(installationId);
        const directory =
          persistence === "none"
            ? await createEphemeralDirectory(installationId)
            : await preparePersistent(installationId);
        try {
          signal?.throwIfAborted();
        } catch (error) {
          if (persistence === "none") {
            await removeEphemeralDirectory(installationId).catch(
              () => undefined
            );
          }
          throw error;
        }
        return Object.freeze({ hostPath: directory, installationId });
      }),

    release: (installationId) =>
      turns.run(installationId, async () => {
        if (await removeEphemeralDirectory(installationId)) {
          return;
        }
        await enforceQuota(
          [
            await ensureDirectory(installationId),
            await existingBackupDirectory(installationId),
          ],
          quotaBytes
        );
      }),

    restoreBackup: (installationId) =>
      turns.run(installationId, async () => {
        const directory = await ensureDirectory(installationId);
        const backups = await existingBackupDirectory(installationId);
        if (backups === undefined) {
          return false;
        }
        const database = path.join(directory, DATABASE_FILE);
        if (
          (await lstat(path.join(backups, EMPTY_BACKUP_FILE)).catch(
            missingOnly
          )) !== undefined
        ) {
          await removeDatabase(database);
          return true;
        }
        const backup = await openHostFile(path.join(backups, BACKUP_FILE));
        if (backup === undefined) {
          return false;
        }
        const temporary = `${database}.${randomUUID()}.restore`;
        try {
          try {
            await copyInto(backup, temporary);
          } finally {
            await backup.close();
          }
          await removeDatabaseSidecars(database);
          const existingDatabase = await lstat(database).catch(missingOnly);
          if (existingDatabase?.isDirectory()) {
            await removeProgramTree(database);
          }
          await rename(temporary, database);
        } finally {
          await rm(temporary, { force: true }).catch(() => undefined);
        }
        return true;
      }),
  };
  return Object.freeze(files);
}

function legacyDirectory(
  legacyRoot: string,
  installationId: InstallationId
): string {
  return path.join(
    legacyRoot,
    createHash("sha256").update(`installation:${installationId}`).digest("hex")
  );
}

async function moveLegacyLiveDirectory(
  legacyRoot: string,
  installationId: InstallationId,
  destination: string
): Promise<void> {
  const legacy = legacyDirectory(legacyRoot, installationId);
  const live = path.join(legacy, LEGACY_LIVE_DIRECTORY);
  const entries = await readdir(live).catch(missingOnly);
  if (entries === undefined) {
    return;
  }
  for (const name of entries) {
    const target = path.join(destination, name);
    if ((await lstat(target).catch(missingOnly)) !== undefined) {
      throw new ModuleInstallationFilesError(
        `Legacy Installation file ${JSON.stringify(name)} already exists in the files directory; both copies were left untouched`
      );
    }
    await moveEntry(path.join(live, name), target);
  }
  await rmdir(live).catch(() => undefined);
  await rmdir(legacy).catch(() => undefined);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function missingOnly(error: unknown): undefined {
  if (!hasErrorCode(error, "ENOENT")) {
    throw error;
  }
}

async function holdsBackup(backups: string): Promise<boolean> {
  for (const name of [BACKUP_FILE, EMPTY_BACKUP_FILE]) {
    if (
      (await lstat(path.join(backups, name)).catch(missingOnly)) !== undefined
    ) {
      return true;
    }
  }
  return false;
}

async function hasSnapshotContent(database: string): Promise<boolean> {
  const metadata = await lstat(database).catch(missingOnly);
  if (metadata !== undefined && !metadata.isFile()) {
    throw new ModuleInstallationFilesError(
      "Installation database is not a real file"
    );
  }
  if (metadata === undefined || metadata.size === 0) {
    return false;
  }
  for (const suffix of DATABASE_SIDECARS) {
    const sidecar = await lstat(`${database}${suffix}`).catch(missingOnly);
    if (sidecar !== undefined && !sidecar.isFile()) {
      throw new ModuleInstallationFilesError(
        "Installation database sidecar is not a real file"
      );
    }
  }
  return true;
}

async function assertRealDirectory(
  directory: string,
  role = "backup directory"
): Promise<void> {
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new ModuleInstallationFilesError(
      `Installation ${role} is not a real directory`
    );
  }
}

async function openHostFile(file: string): Promise<FileHandle | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(
      file,
      // biome-ignore lint/suspicious/noBitwiseOperators: Node open flags require a bitmask to reject symlinks.
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return;
    }
    if (hasErrorCode(error, "ELOOP")) {
      throw new ModuleInstallationFilesError(
        "Installation backup is not a real file",
        { cause: error }
      );
    }
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new ModuleInstallationFilesError(
        "Installation backup is not a real file"
      );
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  return handle;
}

async function copyInto(source: FileHandle, target: string): Promise<void> {
  const destination = await open(target, "wx", PRIVATE_FILE_MODE);
  try {
    const buffer = new Uint8Array(COPY_CHUNK_BYTES);
    let position = 0;
    for (;;) {
      const { bytesRead } = await source.read(
        buffer,
        0,
        buffer.length,
        position
      );
      if (bytesRead === 0) {
        break;
      }
      let written = 0;
      while (written < bytesRead) {
        const { bytesWritten } = await destination.write(
          buffer,
          written,
          bytesRead - written
        );
        written += bytesWritten;
      }
      position += bytesRead;
    }
    await destination.chmod(PRIVATE_FILE_MODE);
  } finally {
    await destination.close();
  }
}

async function removeProgramTree(directory: string): Promise<void> {
  try {
    await rm(directory, { force: false, recursive: true });
  } catch (error) {
    if (!(hasErrorCode(error, "EACCES") || hasErrorCode(error, "EPERM"))) {
      throw error;
    }
    await restoreOwnerAccess(directory);
    await rm(directory, { force: false, recursive: true });
  }
}

async function restoreOwnerAccess(directory: string): Promise<void> {
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    return;
  }
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      await restoreOwnerAccess(path.join(directory, entry.name));
    }
  }
}

async function removePathForce(target: string): Promise<void> {
  try {
    await rm(target, { force: true, recursive: true });
  } catch (error) {
    if (!(hasErrorCode(error, "EACCES") || hasErrorCode(error, "EPERM"))) {
      throw error;
    }
    await restoreOwnerAccess(target);
    await rm(target, { force: true, recursive: true });
  }
}

async function removeDatabaseSidecars(database: string): Promise<void> {
  for (const suffix of DATABASE_SIDECARS) {
    await removePathForce(`${database}${suffix}`);
  }
}

async function removeDatabase(database: string): Promise<void> {
  await removeDatabaseSidecars(database);
  await removePathForce(database);
}

async function moveEntry(source: string, target: string): Promise<void> {
  try {
    await rename(source, target);
  } catch (error) {
    if (!hasErrorCode(error, "EXDEV")) {
      throw error;
    }
    const temporary = `${target}.${randomUUID()}.move`;
    try {
      await cp(source, temporary, {
        dereference: false,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
        recursive: true,
        verbatimSymlinks: true,
      });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true, recursive: true }).catch(
        () => undefined
      );
    }
    await rm(source, { recursive: true });
  }
}

async function enforceQuota(
  directories: readonly (string | undefined)[],
  quotaBytes: number
): Promise<void> {
  let bytes = 0;
  for (const directory of directories) {
    if (directory !== undefined) {
      bytes += await directoryBytes(directory);
    }
  }
  if (bytes > quotaBytes) {
    throw new ModuleInstallationFilesError(
      `Installation files exceed their ${quotaBytes}-byte quota`
    );
  }
}

async function directoryBytes(directory: string): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (!(hasErrorCode(error, "EACCES") || hasErrorCode(error, "EPERM"))) {
      throw error;
    }
    await restoreOwnerAccess(directory);
    entries = await readdir(directory, { withFileTypes: true });
  }
  let total = 0;
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    let metadata: Awaited<ReturnType<typeof lstat>>;
    try {
      metadata = await lstat(target);
    } catch (error) {
      if (!(hasErrorCode(error, "EACCES") || hasErrorCode(error, "EPERM"))) {
        throw error;
      }
      await restoreOwnerAccess(directory);
      metadata = await lstat(target);
    }
    if (metadata.isDirectory()) {
      total += await directoryBytes(target);
    } else {
      total += metadata.size;
    }
  }
  return total;
}
