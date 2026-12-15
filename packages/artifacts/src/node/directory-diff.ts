import type { Dirent } from "node:fs";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";

import type { StorageNode, StorageTree } from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";

import type { EntryInputs, TreeChanges } from "../substrate";

export function descriptor(node: StorageNode): StorageNode {
  if (node.type !== "file") {
    return node;
  }
  return {
    bytes: node.bytes,
    digest: node.digest,
    mime: node.mime,
    type: "file",
  };
}

export async function diffDirectory(
  root: string,
  baseline: StorageTree
): Promise<Required<Pick<TreeChanges, "put" | "remove">> | null> {
  const seen = new Set<string>();
  const put: Record<string, EntryInputs[string]> = Object.create(null);

  async function walk(directory: string, prefix: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`;
      const target = join(directory, entry.name);
      const described = await describeEntry(entry, target);
      if (!described) {
        continue;
      }
      seen.add(path);
      recordChange(put, path, described, baseline);
      if (described.node.type === "directory") {
        await assertDirectory(target);
        await walk(target, `${path}/`);
      }
    }
  }

  await walk(root, "");
  const remove = Object.entries(baseline)
    .filter(
      ([path, node]) =>
        !seen.has(path) &&
        (node.type === "file" ||
          node.type === "directory" ||
          node.type === "symlink")
    )
    .map(([path]) => path);
  return Object.keys(put).length > 0 || remove.length > 0
    ? { put, remove }
    : null;
}

function recordChange(
  put: Record<string, EntryInputs[string]>,
  path: string,
  described: DescribedEntry,
  baseline: StorageTree
): void {
  const previous = Object.hasOwn(baseline, path) ? baseline[path] : undefined;
  if (sameNode(described.node, previous)) {
    return;
  }
  put[path] =
    described.bytes === undefined
      ? described.node
      : {
          bytes: described.bytes,
          mime: previous?.type === "file" ? previous.mime : null,
        };
}

async function assertDirectory(target: string): Promise<void> {
  const stats = await lstat(target);
  if (!stats.isDirectory()) {
    throw new Error(`Artifact entry is not a directory: ${target}`);
  }
}

function sameNode(
  node: StorageNode,
  previous: StorageNode | undefined
): boolean {
  if (node.type === "file") {
    return (
      previous?.type === "file" &&
      previous.digest === node.digest &&
      previous.bytes === node.bytes
    );
  }
  if (node.type === "symlink") {
    return previous?.type === "symlink" && previous.target === node.target;
  }
  return previous?.type === node.type;
}

async function readRegularFile(target: string): Promise<Uint8Array> {
  const file = await open(
    target,
    // biome-ignore lint/suspicious/noBitwiseOperators: Node open flags require a bitmask to reject symlinks and readerless FIFOs.
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stats = await file.stat();
    if (!stats.isFile()) {
      throw new Error(`Artifact entry is not a regular file: ${target}`);
    }
    return await file.readFile();
  } finally {
    await file.close();
  }
}

interface DescribedEntry {
  readonly bytes?: Uint8Array;
  readonly node: StorageNode;
}

async function describeEntry(
  entry: Dirent,
  target: string
): Promise<DescribedEntry | null> {
  if (entry.isSymbolicLink()) {
    return { node: { target: await readlink(target), type: "symlink" } };
  }
  if (entry.isDirectory()) {
    return { node: { type: "directory" } };
  }
  if (entry.isFile()) {
    const bytes = await readRegularFile(target);
    return {
      bytes,
      node: {
        bytes: bytes.byteLength,
        digest: await sha256Hex(bytes),
        mime: null,
        type: "file",
      },
    };
  }
  if (entry.isSocket()) {
    return { node: { type: "socket" } };
  }
  if (entry.isFIFO()) {
    return { node: { type: "pipe" } };
  }
  if (entry.isBlockDevice() || entry.isCharacterDevice()) {
    return { node: { type: "device" } };
  }
  return null;
}
