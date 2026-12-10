import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export interface TempDirOptions {
  readonly realpath?: boolean;
}

export async function tempDir(
  prefix: string,
  options?: TempDirOptions
): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), prefix));
  const root = options?.realpath ? await realpath(created) : created;
  onTestFinished(async () => {
    await rm(root, { force: true, recursive: true });
  });
  return root;
}

export function tempDirSync(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => {
    rmSync(root, { force: true, recursive: true });
  });
  return root;
}
