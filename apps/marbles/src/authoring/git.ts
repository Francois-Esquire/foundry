import type {
  GitSnapshot,
  WorkspaceGit,
  WorkspaceWorktree,
  WorktreeOptions,
} from "@foundry/workspaces";
import { workspace } from "~/authoring/resources";
import type { CommandResult, Exec, ExecOptions } from "~/lib/commands";
import {
  activeRunSandboxConfigured,
  activeRunWorktree,
  borrowedWorktree,
  execInRun,
  isInActiveRun,
} from "~/lib/definitions/context";
import type { LoadedWorkspace, WorkspaceHandle } from "~/lib/definitions/types";
import {
  bindWorkspaceMethods,
  DISPOSE_EPHEMERAL_WORKSPACE,
} from "~/lib/managers/workspace-methods";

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
  | "readBytes"
  | "readText"
  | "refresh"
  | "registration"
  | "save"
  | "scan"
  | "summary"
  | "write"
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

async function disposeLoadedWorkspace(
  pending: Promise<LoadedWorkspace>
): Promise<void> {
  let ws: LoadedWorkspace;
  try {
    ws = await pending;
  } catch {
    return;
  }
  const dispose: unknown = Reflect.get(ws, DISPOSE_EPHEMERAL_WORKSPACE);
  if (typeof dispose === "function") {
    await (dispose as () => Promise<void>)().catch(() => undefined);
  }
}

function createWorktreeHandle(created: WorkspaceWorktree): WorktreeHandle {
  let loaded: Promise<LoadedWorkspace> | undefined;
  let removal: Promise<void> | undefined;

  const workspaceOf = (): Promise<LoadedWorkspace> => {
    if (removal !== undefined) {
      return Promise.reject(
        new Error(`worktree at ${created.root} has been removed`)
      );
    }
    if (loaded === undefined) {
      const pending = workspace
        .load({ path: created.root })
        .catch((error: unknown) => {
          if (loaded === pending) {
            loaded = undefined;
          }
          throw error;
        });
      loaded = pending;
    }
    return loaded;
  };

  const remove = (): Promise<void> => {
    if (removal !== undefined) {
      return removal;
    }
    const pending = (async () => {
      const currentLoaded = loaded;
      loaded = undefined;
      if (currentLoaded !== undefined) {
        await disposeLoadedWorkspace(currentLoaded);
      }
      await created.remove();
    })().catch((error: unknown) => {
      if (removal === pending) {
        removal = undefined;
      }
      throw error;
    });
    removal = pending;
    return pending;
  };

  const exec: Exec = (
    argv: readonly string[],
    options?: ExecOptions
  ): Promise<CommandResult> => {
    if (!isInActiveRun()) {
      return execInRun(argv, options, "worktree.exec()");
    }
    if (removal !== undefined) {
      return Promise.reject(
        new Error(`worktree at ${created.root} has been removed`)
      );
    }
    if (options?.sandbox !== undefined && options.sandbox !== false) {
      return Promise.reject(
        new Error(
          `worktree.exec() cannot run inside an explicit sandbox because worktree "${created.root}" is not mounted in that sandbox. Pass { sandbox: false } to run on the host, or configure a declarative workflow worktree so the sandbox mounts it.`
        )
      );
    }
    if (options?.sandbox === undefined && activeRunSandboxConfigured()) {
      return Promise.reject(
        new Error(
          `worktree.exec() cannot run inside the step's ambient sandbox because worktree "${created.root}" is not mounted in that sandbox. Pass { sandbox: false } to run on the host, or configure a declarative workflow worktree so the sandbox mounts it.`
        )
      );
    }
    return execInRun(
      argv,
      { ...options, cwd: options?.cwd ?? created.root },
      "worktree.exec()"
    );
  };

  const target: Record<string | symbol, unknown> = {
    branch: created.branch,
    exec,
    git: borrowedWorktree(created),
    remove,
    repository: created.repository,
    root: created.root,
    [Symbol.asyncDispose]: remove,
  };

  bindWorkspaceMethods(target, workspaceOf);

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
    return (await workspace.current.git.worktrees()).map(borrowedWorktree);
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
    return (await workspace.current.git.worktrees()).map(borrowedWorktree);
  },
});
