import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isMissingPath } from "@foundry/lib/node/atomic-file";
import { isFilesystemPathWithin } from "@foundry/lib/paths";
import { datasetReader } from "../web/data/dataset-reader";
import type { DatasetManifest } from "../web/data/wire-types";
import { fileTransport, savedDataset } from "./dataset-files";
import { viewerRoot } from "./serve";
import type { WorkspaceState } from "./state";
import { lockState } from "./state";

const DATA_DIRECTORY = "data";
const MARKER = ".spyglass-static-viewer.json";
const LEGACY_MARKER = ".atlas-static-viewer.json";
const FINDER_FILE = ".DS_Store";

export interface ExportOptions {
  state?: string;
}

export interface StaticViewer {
  directory: string;
  manifest: DatasetManifest;
}

interface StaticViewerMarker {
  entries: string[];
}

export async function exportViewer(
  root: string,
  directory: string,
  options: ExportOptions = {}
): Promise<StaticViewer> {
  const viewer = await viewerRoot();
  const { workspace } = await savedDataset(root, options.state);
  const target = resolve(directory);
  await checkPlace(target, [workspace], viewer);
  await checkContents(target);
  const release = lockState(workspace);
  try {
    const manifest = await swapDirectory(target, async (stage) => {
      await cp(viewer, stage, { recursive: true });
      await cp(await realpath(workspace.output), join(stage, DATA_DIRECTORY), {
        recursive: true,
      });
      await writeMarker(stage);
      return datasetReader(
        fileTransport(join(stage, DATA_DIRECTORY))
      ).manifest();
    });
    return { directory: target, manifest };
  } finally {
    release();
  }
}

async function writeMarker(stage: string): Promise<void> {
  const marker: StaticViewerMarker = {
    entries: (await readdir(stage)).sort(),
  };
  await writeFile(join(stage, MARKER), `${JSON.stringify(marker)}\n`);
}

async function checkPlace(
  target: string,
  workspaces: readonly WorkspaceState[],
  viewer: string
): Promise<void> {
  const real = await resolveThroughLinks(target);
  const refuse = (reason: string): never => {
    throw new Error(`${target} ${reason}. Choose another directory.`);
  };
  for (const workspace of workspaces) {
    if (isFilesystemPathWithin(real, workspace.root, sep)) {
      refuse(`holds the workspace ${workspace.root}`);
    }
    if (overlaps(real, await realpath(workspace.directory))) {
      refuse(`overlaps the state directory ${workspace.directory}`);
    }
  }
  if (overlaps(real, await realpath(viewer))) {
    refuse(`overlaps the viewer's files in ${viewer}`);
  }
}

async function resolveThroughLinks(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isMissingPath(error) || dirname(path) === path) {
      throw error;
    }
    return join(await resolveThroughLinks(dirname(path)), basename(path));
  }
}

function overlaps(a: string, b: string): boolean {
  return isFilesystemPathWithin(a, b, sep) || isFilesystemPathWithin(b, a, sep);
}

async function checkContents(target: string): Promise<void> {
  const found = await statIfPresent(target);
  if (found === undefined) {
    return;
  }
  if (found.isSymbolicLink()) {
    throw new Error(
      `${target} is a symbolic link; Spyglass does not write through links. Choose another directory.`
    );
  }
  if (!found.isDirectory()) {
    throw new Error(`${target} is not a directory. Choose another directory.`);
  }
  const written = new Set([
    ...((await readMarker(target))?.entries ?? []),
    MARKER,
    LEGACY_MARKER,
    FINDER_FILE,
  ]);
  const extra = (await readdir(target))
    .sort()
    .find((entry) => !written.has(entry));
  if (extra !== undefined) {
    throw new Error(
      `${target} holds files Spyglass did not write, such as ${extra}. Choose another directory.`
    );
  }
}

async function readMarker(
  directory: string
): Promise<StaticViewerMarker | undefined> {
  const current = join(directory, MARKER);
  const path = (await statIfPresent(current))?.isFile()
    ? current
    : join(directory, LEGACY_MARKER);
  if (!(await statIfPresent(path))?.isFile()) {
    return;
  }
  const text = await readFile(path, "utf8");
  let marker: unknown;
  try {
    marker = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return;
    }
    throw error;
  }
  return isMarker(marker) ? marker : undefined;
}

function isMarker(value: unknown): value is StaticViewerMarker {
  return (
    typeof value === "object" &&
    value !== null &&
    "entries" in value &&
    Array.isArray(value.entries) &&
    value.entries.every((entry) => typeof entry === "string")
  );
}

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissingPath(error)) {
      return;
    }
    throw error;
  }
}

async function swapDirectory<T>(
  target: string,
  write: (stage: string) => Promise<T>
): Promise<T> {
  await mkdir(dirname(target), { recursive: true });
  const stage = `${target}.export-${randomUUID()}`;
  const previous = `${target}.previous-${randomUUID()}`;
  let movedAside = false;
  let written: T;
  try {
    written = await write(stage);
    if (await statIfPresent(target)) {
      await rename(target, previous);
      movedAside = true;
    }
    await rename(stage, target);
  } catch (error) {
    if (movedAside) {
      await rename(previous, target).catch(ignoreCleanupFailure);
    }
    throw error;
  } finally {
    await rm(stage, { force: true, recursive: true }).catch(
      ignoreCleanupFailure
    );
  }
  if (movedAside) {
    await rm(previous, { force: true, recursive: true }).catch(
      ignoreCleanupFailure
    );
  }
  return written;
}

const ignoreCleanupFailure = (): undefined => undefined;
