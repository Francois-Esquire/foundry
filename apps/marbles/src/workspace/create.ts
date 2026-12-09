import { mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isModulePath, sourceIndexFile } from "~/workspace/source";
import {
  renderIndexConfig,
  renderModule,
  type SetupDraft,
} from "~/workspace/templates";

function isAlreadyExistsError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

function starterFileName(name: string): string {
  return name.toLowerCase() === "index" ? "index-step.ts" : `${name}.ts`;
}

async function scaffoldIndexConfig(directory: string): Promise<void> {
  if (sourceIndexFile(directory) !== undefined) {
    return;
  }
  try {
    await writeFile(join(directory, "index.ts"), renderIndexConfig(), {
      flag: "wx",
    });
  } catch (error) {
    if (
      !(isAlreadyExistsError(error) && sourceIndexFile(directory) !== undefined)
    ) {
      throw error;
    }
  }
}

export async function createStarter(
  path: string,
  draft: SetupDraft
): Promise<string> {
  const source = renderModule(draft);
  const directorySource = !isModulePath(path);
  const file = directorySource ? join(path, starterFileName(draft.name)) : path;
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(file, source, { flag: "wx" });
  } catch (error) {
    if (isAlreadyExistsError(error)) {
      throw new Error(
        `Module already exists at ${file}. It was not overwritten. Restart Marbles to load it.`,
        { cause: error }
      );
    }
    throw error;
  }
  if (directorySource) {
    try {
      await scaffoldIndexConfig(path);
    } catch (error) {
      await unlink(file).catch(() => undefined);
      throw error;
    }
  }
  return file;
}
