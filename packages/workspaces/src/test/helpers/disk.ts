import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";

export type Tree = Readonly<Record<string, string | Uint8Array>>;

const made: string[] = [];

afterAll(async () => {
  await Promise.all(
    made.splice(0).map((path) => rm(path, { force: true, recursive: true }))
  );
});

export async function tempDirectory(label = "workspace"): Promise<string> {
  const path = await realpath(
    await mkdtemp(join(tmpdir(), `foundry-${label}-`))
  );
  made.push(path);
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
