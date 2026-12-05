import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  SpyglassSourceTreeInput,
  SpyglassWasmWorkspace,
} from "../wasm/runtime";
import { type DatasetReader, datasetReader } from "../web/data/dataset-reader";
import type {
  DatasetManifest,
  PackageInternals,
  PackageReport,
  WorkspaceReport,
} from "../web/data/wire-types";
import { fileTransport } from "./dataset-files";
import { recoverDirectory, replaceDirectory } from "./directory-publication";
import { createWasmWorkspace } from "./engine";
import { collectGitHistory } from "./git";
import {
  lockState,
  recordSavedDataset,
  recordWorkspace,
  resolveRoot,
  workspaceState,
} from "./state";
import { walkWorkspace } from "./walk";

export interface ScanProgressEvent {
  detail?: string;
  kind: "phase";
  phase: string;
}

export interface ScanOptions {
  onProgress?: (event: ScanProgressEvent) => void;
  state?: string;
}

export interface WorkspaceScan {
  manifest: DatasetManifest;
  output: string;
  workspaceReport(): Promise<WorkspaceReport>;
}

export interface Scan extends WorkspaceScan {
  internals(name: string): Promise<PackageInternals>;
  packageReport(name: string): Promise<PackageReport>;
}

let lastTimestampMs = 0;

function uniqueTimestamp(): string {
  const now = Date.now();
  const next = now <= lastTimestampMs ? lastTimestampMs + 1 : now;
  lastTimestampMs = next;
  return new Date(next).toISOString();
}

function buildSourceTree(
  root: string,
  includeInternals: boolean,
  onProgress?: (event: ScanProgressEvent) => void
): SpyglassSourceTreeInput {
  onProgress?.({ kind: "phase", phase: "walk" });
  const walked = walkWorkspace(root);
  onProgress?.({ kind: "phase", phase: "git" });
  const gitInfo = collectGitHistory(root);
  return {
    ...(walked.config !== undefined && { config: walked.config }),
    files: walked.files,
    ...(gitInfo.git !== undefined && { git: gitInfo.git }),
    ...(gitInfo.unavailableReason !== undefined && {
      gitUnavailableReason: gitInfo.unavailableReason,
    }),
    options: {
      analyzedAt: uniqueTimestamp(),
      includeInternals,
      includeModuleEdges: true,
    },
    root,
  };
}

function analyzeSourceTree(
  sourceTree: SpyglassSourceTreeInput,
  onProgress?: (event: ScanProgressEvent) => void
): SpyglassWasmWorkspace {
  const workspace = createWasmWorkspace();
  workspace.loadSourceTree(sourceTree);
  workspace.analyze((phase, detail) => {
    onProgress?.({
      kind: "phase",
      phase,
      ...(detail !== undefined && { detail }),
    });
  });
  return workspace;
}

function removeAbandonedStages(directory: string): void {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith(".stage-")) {
      rmSync(join(directory, name), { force: true, recursive: true });
    }
  }
}

async function runAndPublish(
  root: string,
  includeInternals: boolean,
  options: ScanOptions
): Promise<{ manifest: DatasetManifest; output: string }> {
  const state = await workspaceState(root, options.state);
  const release = lockState(state);
  const stage = join(state.directory, `.stage-${randomUUID()}`);
  try {
    recoverDirectory(state.output);
    removeAbandonedStages(state.directory);
    recordWorkspace(state);
    const sourceTree = buildSourceTree(
      state.root,
      includeInternals,
      options.onProgress
    );
    const workspace = analyzeSourceTree(sourceTree, options.onProgress);

    options.onProgress?.({ kind: "phase", phase: "write" });
    mkdirSync(stage, { recursive: true });
    for (const relPath of workspace.listFiles()) {
      const content = workspace.readFile(relPath);
      if (content === undefined) {
        continue;
      }
      const target = join(stage, relPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
    }

    replaceDirectory(stage, state.output);
    recordSavedDataset(state);
    const manifest = JSON.parse(workspace.manifestJson()) as DatasetManifest;
    return { manifest, output: state.output };
  } catch (error) {
    rmSync(stage, { force: true, recursive: true });
    throw error;
  } finally {
    release();
  }
}

async function readPinned<T>(
  output: string,
  generatedAt: string,
  read: (reader: DatasetReader) => Promise<T>
): Promise<T> {
  const fresh = () =>
    datasetReader(fileTransport(output), { pin: generatedAt });
  const value = await read(fresh());
  await fresh().manifest();
  return value;
}

async function scanFull(
  root: string,
  options: ScanOptions = {}
): Promise<Scan> {
  const { manifest, output } = await runAndPublish(root, true, options);
  const { generatedAt } = manifest;
  return {
    internals: (name) =>
      readPinned(output, generatedAt, (reader) => reader.internals(name)),
    manifest,
    output,
    packageReport: (name) =>
      readPinned(output, generatedAt, (reader) => reader.packageReport(name)),
    workspaceReport: () =>
      readPinned(output, generatedAt, (reader) => reader.workspaceReport()),
  };
}

async function scanWorkspace(
  root: string,
  options: ScanOptions = {}
): Promise<WorkspaceScan> {
  const { manifest, output } = await runAndPublish(root, false, options);
  const { generatedAt } = manifest;
  return {
    manifest,
    output,
    workspaceReport: () =>
      readPinned(output, generatedAt, (reader) => reader.workspaceReport()),
  };
}

async function scanPackage(
  root: string,
  name: string,
  options: Pick<ScanOptions, "onProgress"> = {}
): Promise<PackageInternals> {
  const resolved = await resolveRoot(root);
  const sourceTree = buildSourceTree(resolved, true, options.onProgress);
  const workspace = analyzeSourceTree(sourceTree, options.onProgress);
  const reader = datasetReader(async (path) => {
    const raw = workspace.readFile(path);
    return raw === undefined ? undefined : (JSON.parse(raw) as unknown);
  });
  return reader.internals(name);
}

export const scan = Object.assign(scanFull, {
  package: scanPackage,
  workspace: scanWorkspace,
});
