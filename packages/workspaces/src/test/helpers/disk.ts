import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";

export type Tree = Readonly<Record<string, string | Uint8Array>>;

export async function tempDirectory(label = "workspace"): Promise<string> {
  const path = await realpath(
    await mkdtemp(join(tmpdir(), `foundry-${label}-`))
  );
  onTestFinished(() => rm(path, { force: true, recursive: true }));
  return path;
}

export async function writeTree(root: string, tree: Tree): Promise<void> {
  for (const [relativePath, contents] of Object.entries(tree)) {
    const absolute = join(root, relativePath);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, contents);
  }
}

export async function makeRoot(tree: Tree = {}): Promise<string> {
  const root = await tempDirectory();
  await writeTree(root, tree);
  return root;
}
