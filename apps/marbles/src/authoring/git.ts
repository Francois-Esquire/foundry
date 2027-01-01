import type {
  GitSnapshot,
  OpenWorktreeOptions,
  WorkspaceGit,
  WorkspaceWorktree,
  WorktreeOptions,
} from "@foundry/workspaces";
import { workspace } from "~/authoring/resources";
import { activeHost, instanceRuntime } from "~/authoring/runtime";
import type { CommandResult, Exec, ExecOptions } from "~/lib/commands";
import {
  activeRunEnvironment,
  activeRunId,
  activeRunSandboxConfigured,
  activeRunWorktree,
  activeWorktreeEventEmitter,
  borrowedWorktree,
  connectActiveRunWorktree,
  emitActiveWorktreeEvent,
  execInRun,
  isInActiveRun,
  withConnectedWorktree,
  withCreatedWorktree,
} from "~/lib/definitions/context";
import type {
  LoadedWorkspace,
  WorkspaceHandle,
  WorktreeConnectTarget,
} from "~/lib/definitions/types";
import {
  type DomainEvent,
  type Observable,
  observable,
  WORKTREES,
  type WorktreeEvent,
  worktreeEvent,
} from "~/lib/events/source";
import {
  bindWorkspaceMethods,
  DISPOSE_EPHEMERAL_WORKSPACE,
} from "~/lib/managers/workspace-methods";

type WorktreeBody = (worktree: WorkspaceWorktree) => unknown;

export interface GitResource {
  hasBranch(name: string): Promise<boolean>;
  head(): Promise<string>;
  isDirty(): Promise<boolean>;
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

export type WorktreeConnectOptions = OpenWorktreeOptions;

export interface WorktreeResource
  extends Observable<DomainEvent<WorktreeEvent>> {
  connect(
    target: WorktreeConnectTarget,
    options?: WorktreeConnectOptions
  ): Promise<WorkspaceWorktree>;
  connect<T>(
    target: WorktreeConnectTarget,
    body: (worktree: WorkspaceWorktree) => Promise<T> | T
  ): Promise<T>;
  connect<T>(
    target: WorktreeConnectTarget,
    options: WorktreeConnectOptions,
    body: (worktree: WorkspaceWorktree) => Promise<T> | T
  ): Promise<T>;
  create<T>(body: (worktree: WorkspaceWorktree) => Promise<T> | T): Promise<T>;
  create<T>(
    options: WorktreeOptions,
    body: (worktree: WorkspaceWorktree) => Promise<T> | T
  ): Promise<T>;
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

type WorktreeEventEmitter = (event: WorktreeEvent) => Promise<void>;

function currentWorktreeEmitter(): WorktreeEventEmitter | undefined {
  const fromRun = activeWorktreeEventEmitter();
  if (fromRun !== undefined) {
    return fromRun;
  }
  try {
    return activeHost()?.bindings.emitWorktreeEvent;
  } catch {
    return undefined;
  }
}

async function emitWorktreeLifecycle(
  event:
    | { readonly owned: true; readonly type: "worktree.created" }
    | { readonly owned: boolean; readonly type: "worktree.removed" },
  target: WorkspaceWorktree,
  fallbackEmitter?: WorktreeEventEmitter
): Promise<void> {
  const runId = activeRunId();
  const payload = worktreeEvent({
    branch: target.branch,
    repository: target.repository,
    root: target.root,
    ...(runId === null ? {} : { runId }),
    ...event,
  });
  if (await emitActiveWorktreeEvent(payload)) {
    return;
  }
  if (!(await emitHostWorktreeEvent(payload))) {
    await fallbackEmitter?.(payload);
  }
}

async function emitHostWorktreeEvent(payload: WorktreeEvent): Promise<boolean> {
  try {
    const emit = activeHost()?.bindings.emitWorktreeEvent;
    if (!emit) {
      return false;
    }
    await emit(payload);
    return true;
  } catch {
    return false;
  }
}

function createWorktreeHandle(
  created: WorkspaceWorktree,
  capturedEmitter?: WorktreeEventEmitter
): WorktreeHandle {
  let loaded: Promise<LoadedWorkspace> | undefined;
  let removal: Promise<void> | undefined;
  let emittedRemoval = false;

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
      if (!emittedRemoval) {
        emittedRemoval = true;
        await emitWorktreeLifecycle(
          { owned: true, type: "worktree.removed" },
          created,
          capturedEmitter
        );
      }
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
  get root(): string {
    return workspace.current.git.root;
  },
  async status(): Promise<GitSnapshot> {
    return await workspace.current.git.status();
  },
});

function connectWorktree(
  target: WorktreeConnectTarget,
  optionsOrBody?:
    | WorktreeConnectOptions
    | ((worktree: WorkspaceWorktree) => Promise<unknown> | unknown),
  maybeBody?: (worktree: WorkspaceWorktree) => Promise<unknown> | unknown
): Promise<unknown> {
  if (typeof optionsOrBody === "function") {
    return withConnectedWorktree(target, undefined, optionsOrBody);
  }
  if (typeof maybeBody === "function") {
    return withConnectedWorktree(target, optionsOrBody, maybeBody);
  }
  return connectActiveRunWorktree(target, optionsOrBody);
}

export const worktree: WorktreeResource = Object.freeze(
  observable(
    {
      connect: connectWorktree as WorktreeResource["connect"],
      async create(
        first?: WorktreeOptions | WorktreeBody,
        second?: WorktreeBody
      ): Promise<unknown> {
        const body = typeof first === "function" ? first : second;
        const options = typeof first === "function" ? undefined : first;
        if (body !== undefined) {
          const workspaces =
            activeRunEnvironment()?.workspaces ??
            (await instanceRuntime()).workspaces;
          return await workspaces.inWorktree(
            workspace.current.git,
            options ?? {},
            (cut) => withCreatedWorktree(cut, body)
          );
        }
        const created = await workspace.current.git.worktree(options);
        const capturedEmitter = currentWorktreeEmitter();
        await emitWorktreeLifecycle(
          { owned: true, type: "worktree.created" },
          created,
          capturedEmitter
        );
        return createWorktreeHandle(created, capturedEmitter);
      },
      get current(): WorkspaceWorktree | null {
        return activeRunWorktree();
      },
      async list(): Promise<readonly WorkspaceWorktree[]> {
        return (await workspace.current.git.worktrees()).map(borrowedWorktree);
      },
    },
    WORKTREES
  ) as WorktreeResource
);
