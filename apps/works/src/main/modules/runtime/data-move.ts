import { lstat, mkdir, readdir, rename, rmdir } from "node:fs/promises";
import path from "node:path";
import { hasErrorCode } from "@foundry/lib/node/atomic-file";
import { ModuleRuntimeError } from "./controller";

const DEFAULT_DATABASES = ["data.sqlite", "data.sqlite.bak"] as const;

interface ModuleDataAdmission {
  readonly checkDatabase: (file: string) => Promise<void>;
  readonly databases?: readonly string[];
  readonly from: string;
  readonly to: string;
}

async function migrateLegacyDirectory(
  data: ModuleDataAdmission,
  databases: readonly string[],
  staging: string
): Promise<void> {
  const legacy = await lstat(data.from).catch(missing);
  if (legacy === undefined) {
    return;
  }
  if (!legacy.isDirectory() || legacy.isSymbolicLink()) {
    throw offlineRecoveryError(data.from, data.to, staging);
  }
  if ((await readdir(data.from)).length === 0) {
    return;
  }
  const destination = await lstat(data.to).catch(missing);
  if (
    destination !== undefined &&
    (!destination.isDirectory() ||
      destination.isSymbolicLink() ||
      (await readdir(data.to)).length > 0)
  ) {
    throw offlineRecoveryError(data.from, data.to, staging);
  }
  await verifyDatabases(data.from, databases, data.checkDatabase);
  await mkdir(path.dirname(data.to), { mode: 0o700, recursive: true });
  if (destination !== undefined) {
    await rmdir(data.to);
  }
  await rename(data.from, data.to);
}

export async function admitModuleData(
  data: ModuleDataAdmission
): Promise<void> {
  const databases = data.databases ?? DEFAULT_DATABASES;
  const staging = path.join(path.dirname(data.to), ".data-moving");
  if ((await lstat(staging).catch(missing)) !== undefined) {
    throw offlineRecoveryError(data.from, data.to, staging);
  }
  await migrateLegacyDirectory(data, databases, staging);

  const destination = await lstat(data.to).catch(missing);
  if (
    destination !== undefined &&
    (!destination.isDirectory() || destination.isSymbolicLink())
  ) {
    throw new ModuleRuntimeError(
      "The Module's data folder must be a real directory"
    );
  }
  await verifyDatabases(data.to, databases, data.checkDatabase);
}

async function verifyDatabases(
  directory: string,
  databases: readonly string[],
  checkDatabase: (file: string) => Promise<void>
): Promise<void> {
  for (const name of databases) {
    const file = path.join(directory, name);
    const entry = await lstat(file).catch(missing);
    if (entry !== undefined) {
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new ModuleRuntimeError(
          "A Module database must be a regular file"
        );
      }
      await checkDatabase(file);
    }
  }
}

function offlineRecoveryError(
  from: string,
  to: string,
  staging: string
): ModuleRuntimeError {
  return new ModuleRuntimeError(
    `Legacy Module data requires offline recovery. Close every Works version and database tool. Back up ${from}, ${to}, and ${staging} before changing them. Reconcile any copies into ${to}, verify the recovered database and files, then move the legacy directory and any staging directory aside before retrying. No files were changed.`
  );
}

function missing(error: unknown): undefined {
  if (!hasErrorCode(error, "ENOENT")) {
    throw error;
  }
}
