import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { link, mkdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isModulePath, sourceIndexFile } from "~/workspace/source";
import {
  renderIndexConfig,
  renderModule,
  renderTsconfig,
  type SetupDraft,
} from "~/workspace/templates";

function isAlreadyExistsError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

function starterFileName(name: string): string {
  return name.toLowerCase() === "index" ? "index-step.ts" : `${name}.ts`;
}

async function scaffoldAtomicFile(
  target: string,
  content: string,
  existsCheck: () => boolean
): Promise<boolean> {
  if (existsCheck()) {
    return false;
  }
  const temp = join(
    dirname(target),
    `.${resolve(target).split("/").at(-1) ?? "tmp"}.${process.pid}.${randomUUID()}.tmp`
  );
  await writeFile(temp, content, { flag: "wx" });
  try {
    await link(temp, target);
    return true;
  } catch (error) {
    if (isAlreadyExistsError(error) && existsCheck()) {
      return false;
    }
    throw error;
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

function scaffoldIndexConfig(directory: string): Promise<boolean> {
  return scaffoldAtomicFile(
    join(directory, "index.ts"),
    renderIndexConfig(),
    () => sourceIndexFile(directory) !== undefined
  );
}

function scaffoldTsconfig(directory: string): Promise<boolean> {
  const target = join(directory, "tsconfig.json");
  return scaffoldAtomicFile(
    target,
    renderTsconfig(),
    () => existsSync(target) && statSync(target).isFile()
  );
}

async function removeEmptyCreatedDirs(
  leaf: string,
  rootCreated: string | undefined
): Promise<void> {
  if (rootCreated === undefined) {
    return;
  }
  const stop = resolve(rootCreated);
  let current: string | undefined = resolve(leaf);
  while (current !== undefined) {
    try {
      await rmdir(current);
    } catch {
      return;
    }
    if (current === stop) {
      return;
    }
    const parent = dirname(current);
    current = parent === current ? undefined : parent;
  }
}

export async function createStarter(
  path: string,
  draft: SetupDraft
): Promise<string> {
  const source = renderModule(draft);
  const directorySource = !isModulePath(path);
  const file = directorySource ? join(path, starterFileName(draft.name)) : path;
  const createdDir = await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(file, source, { flag: "wx" });
  } catch (error) {
    await removeEmptyCreatedDirs(dirname(file), createdDir);
    if (isAlreadyExistsError(error)) {
      throw new Error(
        `Module already exists at ${file}. It was not overwritten. Restart Marbles to load it.`,
        { cause: error }
      );
    }
    throw error;
  }
  if (directorySource) {
    let createdIndex = false;
    try {
      createdIndex = await scaffoldIndexConfig(path);
      await scaffoldTsconfig(path);
    } catch (error) {
      if (createdIndex) {
        await unlink(join(path, "index.ts")).catch(() => undefined);
      }
      await unlink(file).catch(() => undefined);
      await removeEmptyCreatedDirs(path, createdDir);
      throw error;
    }
  }
  return file;
}
