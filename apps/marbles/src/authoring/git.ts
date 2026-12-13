import type {
  GitSnapshot,
  WorkspaceGit,
  WorkspaceWorktree,
  WorktreeOptions,
} from "@foundry/workspaces";
import { workspace } from "~/authoring/resources";
import type { CommandResult, Exec, ExecOptions } from "~/lib/commands";
import { activeRunWorktree, execInRun } from "~/lib/definitions/context";
import type { LoadedWorkspace, WorkspaceHandle } from "~/lib/definitions/types";
import { WORKSPACE_METHODS } from "~/lib/managers/workspace-methods";

type WorkspaceMethod = (...args: unknown[]) => Promise<unknown>;

export interface GitResource {
  hasBranch(name: string): Promise<boolean>;
  head(): Promise<string>;
  isDirty(): Promise<boolean>;
  listWorktrees(): Promise<readonly WorkspaceWorktree[]>;
  readonly root: string;
  status(): Promise<GitSnapshot>;
}

export type WorktreeHandle = Pick<
  WorkspaceHandle,
  | "createFile"
  | "entries"
  | "files"
  | "read"
  | "refresh"
  | "registration"
  | "save"
  | "scan"
  | "summary"
> & {
  readonly branch: string | null;
  readonly exec: Exec;
  readonly git: WorkspaceGit;
  remove(): Promise<void>;
  readonly repository: string;
  readonly root: string;
  [Symbol.asyncDispose](): Promise<void>;
};

export interface WorktreeResource {
  create(options?: WorktreeOptions): Promise<WorktreeHandle>;
  readonly current: WorkspaceWorktree | null;
  list(): Promise<readonly WorkspaceWorktree[]>;
}

function createWorktreeHandle(created: WorkspaceWorktree): WorktreeHandle {
  let loaded: Promise<LoadedWorkspace> | undefined;
  let removal: Promise<void> | undefined;

  const workspaceOf = (): Promise<LoadedWorkspace> => {
    loaded ??= workspace.load({ path: created.root });
    return loaded;
  };

  const remove = (): Promise<void> => {
    removal ??= created.remove();
    return removal;
  };

  const exec: Exec = (
    argv: readonly string[],
    options?: ExecOptions
  ): Promise<CommandResult> =>
    execInRun(argv, { ...options, cwd: options?.cwd ?? created.root });

  const target: Record<string | symbol, unknown> = {
    branch: created.branch,
    exec,
    git: created,
    remove,
    repository: created.repository,
    root: created.root,
    [Symbol.asyncDispose]: remove,
  };

  for (const name of WORKSPACE_METHODS) {
    target[name] = async (...args: unknown[]) => {
      const ws = await workspaceOf();
      return (Reflect.get(ws, name) as WorkspaceMethod).apply(ws, args);
    };
  }

  return target as unknown as WorktreeHandle;
}

export const git: GitResource = Object.freeze({
  async hasBranch(name: string): Promise<boolean> {
    return await workspace.current.git.hasBranch(name);
  },
  async head(): Promise<string> {
    return await workspace.current.git.head();
  },
  async isDirty(): Promise<boolean> {
    return await workspace.current.git.isDirty();
  },
  async listWorktrees(): Promise<readonly WorkspaceWorktree[]> {
    return await workspace.current.git.worktrees();
  },
  get root(): string {
    return workspace.current.git.root;
  },
  async status(): Promise<GitSnapshot> {
    return await workspace.current.git.status();
  },
});

export const worktree: WorktreeResource = Object.freeze({
  async create(options?: WorktreeOptions): Promise<WorktreeHandle> {
    const created = await workspace.current.git.worktree(options);
    return createWorktreeHandle(created);
  },
  get current(): WorkspaceWorktree | null {
    return activeRunWorktree();
  },
  async list(): Promise<readonly WorkspaceWorktree[]> {
    return await workspace.current.git.worktrees();
  },
});
