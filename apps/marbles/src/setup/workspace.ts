import { relative } from "node:path";
import { type StarterKind, starterFor } from "~/setup/starters";
import type {
  WorkspaceScaffoldResult,
  WorkspaceSetupState,
} from "~/setup/types";
import { createStarter } from "~/workspace/create";
import { findWorkspace, recordedWorkspace } from "~/workspace/open";
import { sourceFiles, sourceIndexFile } from "~/workspace/source";
import { DEFAULT_DRAFT, type SetupDraft } from "~/workspace/templates";

export interface InspectWorkspaceOptions {
  readonly config: string;
  readonly directory: string;
  readonly marblesDir: string;
  readonly workspacesDir?: string;
}

export async function inspectWorkspaceSetup(
  options: InspectWorkspaceOptions
): Promise<WorkspaceSetupState> {
  const { config, configPath, workspace } = findWorkspace({
    artifacts: "",
    config: options.config,
    directory: options.directory,
    marblesDir: options.marblesDir,
    ...(options.workspacesDir === undefined
      ? {}
      : { workspacesDir: options.workspacesDir }),
  });
  const recorded = await recordedWorkspace(
    {
      marblesDir: options.marblesDir,
      ...(options.workspacesDir === undefined
        ? {}
        : { workspacesDir: options.workspacesDir }),
    },
    workspace.id
  );
  const files = sourceFiles(configPath) ?? [];
  const hasIndex = sourceIndexFile(configPath) !== undefined;
  return {
    configPath,
    files: files.map((file) => relative(workspace.root, file)),
    hasIndex,
    hasSource: config !== null,
    recorded: recorded !== undefined,
    recordedConfig: recorded?.config ?? null,
    root: workspace.root,
    workspaceId: workspace.id,
  };
}

export interface ScaffoldWorkspaceOptions {
  readonly configPath: string;
  readonly draft?: SetupDraft;
  readonly skipIfExists?: boolean;
  readonly starter?: StarterKind;
}

export async function scaffoldWorkspace(
  options: ScaffoldWorkspaceOptions
): Promise<WorkspaceScaffoldResult> {
  const { draft, source } = starterFor(
    options.starter ?? "agent",
    options.draft ?? DEFAULT_DRAFT
  );
  const existing = sourceFiles(options.configPath);
  if (options.skipIfExists && existing !== undefined && existing.length > 0) {
    return {
      created: false,
      message: `Workspace already configured at ${options.configPath} (kept existing files).`,
    };
  }
  try {
    const file = await createStarter(options.configPath, draft, source);
    return {
      created: true,
      file,
      message: `Created starter step "${draft.name}" at ${file}.`,
    };
  } catch (error) {
    if (
      options.skipIfExists &&
      error instanceof Error &&
      error.message.includes("not overwritten")
    ) {
      return {
        created: false,
        message: error.message,
      };
    }
    throw error;
  }
}
