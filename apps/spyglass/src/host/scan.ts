import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SpyglassSourceTreeInput } from "../wasm/runtime";
import { datasetReader } from "../web/data/dataset-reader";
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

function runAndPublish(
  root: string,
  includeInternals: boolean,
  options: ScanOptions
): Promise<{ manifest: DatasetManifest; output: string }> {
  return (async () => {
    const state = await workspaceState(root, options.state);
    recoverDirectory(state.output);
    const release = lockState(state);
    const stage = join(state.directory, `.stage-${randomUUID()}`);
    try {
      recordWorkspace(state);
      const sourceTree = buildSourceTree(
        state.root,
        includeInternals,
        options.onProgress
      );
      const workspace = createWasmWorkspace();
      workspace.loadSourceTree(sourceTree);
      workspace.analyze((phase, detail) => {
        options.onProgress?.({
          kind: "phase",
          phase,
          ...(detail !== undefined && { detail }),
        });
      });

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
  })();
}

function pinnedReader(output: string, generatedAt: string) {
  return datasetReader(fileTransport(output), { pin: generatedAt });
}

async function scanFull(
  root: string,
  options: ScanOptions = {}
): Promise<Scan> {
  const { manifest, output } = await runAndPublish(root, true, options);
  const { generatedAt } = manifest;
  return {
    internals: (name) => pinnedReader(output, generatedAt).internals(name),
    manifest,
    output,
    packageReport: (name) =>
      pinnedReader(output, generatedAt).packageReport(name),
    workspaceReport: () => pinnedReader(output, generatedAt).workspaceReport(),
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
    workspaceReport: () => pinnedReader(output, generatedAt).workspaceReport(),
  };
}

async function scanPackage(
  root: string,
  name: string,
  options: Pick<ScanOptions, "onProgress"> = {}
): Promise<PackageInternals> {
  const resolved = await resolveRoot(root);
  const sourceTree = buildSourceTree(resolved, true, options.onProgress);
  const workspace = createWasmWorkspace();
  workspace.loadSourceTree(sourceTree);
  workspace.analyze((phase, detail) => {
    options.onProgress?.({
      kind: "phase",
      phase,
      ...(detail !== undefined && { detail }),
    });
  });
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
