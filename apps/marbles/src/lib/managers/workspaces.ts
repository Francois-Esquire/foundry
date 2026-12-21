import type { Workspace as PackageWorkspace } from "@foundry/workspaces";
import { ambient } from "~/lib/async-context";
import type { ManagerArgs } from "~/lib/definitions/bindings";
import type {
  LoadedWorkspace,
  ScopedWorkspaces,
  WorkspaceDefinition,
  WorkspaceGit,
  WorkspaceHandle,
  WorkspaceWorktree,
  WorktreeOptions,
} from "~/lib/definitions/types";
import { withinDurableContext } from "~/lib/durable";
import { type WorktreeEvent, worktreeEvent } from "~/lib/events/source";
import {
  bindWorkspaceMethods,
  DISPOSE_EPHEMERAL_WORKSPACE,
} from "~/lib/managers/workspace-methods";
import type { ExecutionContext } from "~/lib/runs/context";
import { withinContext } from "~/lib/runs/context";
import { current } from "~/lib/runs/scope";
import { resolvePath } from "~/lib/shared/paths";

export type PortableWorkspace = Pick<
  PackageWorkspace,
  | "createFile"
  | "entries"
  | "files"
  | "id"
  | "read"
  | "readBytes"
  | "readText"
  | "refresh"
  | "registration"
  | "save"
  | "scan"
  | "source"
  | "summary"
  | "write"
> & {
  close?(): Promise<void>;
  readonly git?: WorkspaceGit;
  remove?(): Promise<void>;
  readonly root: string;
};

export interface WorkspaceCatalogue {
  closeAll(): Promise<void>;
  load(input: { readonly path: string }): Promise<PortableWorkspace>;
}

export interface WorkspacesDeps {
  readonly catalogue?: WorkspaceCatalogue;
  readonly context?: ExecutionContext;
  readonly ensureDir?: (path: string) => void;
  readonly gitAt?: (root: string) => WorkspaceGit | undefined;
  readonly onWorktreeEvent?: (event: WorktreeEvent) => Promise<void>;
  readonly root: string;
  readonly worktreeHome?: string;
}

function wrapGit<G extends WorkspaceGit>(
  target: G,
  worktreeHome: string | undefined,
  ensureDir: ((path: string) => void) | undefined
): G {
  const withHome = (options: WorktreeOptions = {}): WorktreeOptions => {
    const home = options.home ?? worktreeHome;
    if (home === undefined) {
      return options;
    }
    ensureDir?.(home);
    return { ...options, home };
  };
  const wrap = <W extends WorkspaceGit>(worktree: W) =>
    wrapGit(worktree, worktreeHome, ensureDir);
  const overrides: Partial<WorkspaceGit> = {
    openWorktree: async (path, options) =>
      wrap(await target.openWorktree(path, options)),
    worktree: async (options?: WorktreeOptions) =>
      wrap(await target.worktree(withHome(options))),
    worktrees: async () => (await target.worktrees()).map(wrap),
  };
  return new Proxy(target, {
    get(object, property) {
      if (Object.hasOwn(overrides, property)) {
        return Reflect.get(overrides, property);
      }
      const value = Reflect.get(object, property, object);
      return typeof value === "function" ? value.bind(object) : value;
    },
  });
}

function handle(
  root: string,
  loaded: () => Promise<PortableWorkspace>,
  gitOf: () => WorkspaceGit | undefined,
  worktreeHome: string | undefined,
  ensureDir: ((path: string) => void) | undefined
): WorkspaceHandle {
  const target: Record<string | symbol, unknown> = { root };
  bindWorkspaceMethods(target, loaded);
  Object.defineProperty(target, "git", {
    enumerable: true,
    get() {
      const found = gitOf();
      if (!found) {
        throw new Error(
          `${root} is not a git repository; workspaces.*.git needs one`
        );
      }
      return wrapGit(found, worktreeHome, ensureDir);
    },
  });
  return target as unknown as WorkspaceHandle;
}

export class WorkspacesManager implements ScopedWorkspaces {
  readonly #deps: WorkspacesDeps;
  readonly current: WorkspaceHandle;

  constructor(deps: WorkspacesDeps) {
    this.#deps = deps;
    let currentLoaded: Promise<PortableWorkspace> | undefined;
    this.current = handle(
      deps.root,
      () => {
        currentLoaded ??= this.#load(".");
        return currentLoaded;
      },
      () => deps.gitAt?.(deps.root),
      deps.worktreeHome,
      deps.ensureDir
    );
  }

  get system(): WorkspaceCatalogue {
    if (this.#deps.catalogue === undefined) {
      throw new Error(
        "workspaces catalogue is not configured; provide options.workspaces"
      );
    }
    return this.#deps.catalogue;
  }

  get root(): string {
    return this.#deps.root;
  }

  gitAt(root: string): WorkspaceGit | undefined {
    const resolved = resolvePath(this.#deps.root, root);
    const git = this.#deps.gitAt?.(resolved);
    return git === undefined
      ? undefined
      : wrapGit(git, this.#deps.worktreeHome, this.#deps.ensureDir);
  }

  handleFor(root: string, gitOverride?: WorkspaceGit): WorkspaceHandle {
    const resolved = resolvePath(this.#deps.root, root);
    let cached: Promise<PortableWorkspace> | undefined;
    return handle(
      resolved,
      () => {
        cached ??= this.#load(resolved);
        return cached;
      },
      () => gitOverride ?? this.#deps.gitAt?.(resolved),
      this.#deps.worktreeHome,
      this.#deps.ensureDir
    );
  }

  #load(path: string): Promise<PortableWorkspace> {
    return this.system.load({
      path: resolvePath(this.#deps.root, path),
    });
  }

  async load(
    ref: WorkspaceDefinition | { readonly path: string }
  ): Promise<LoadedWorkspace> {
    const workspace = await this.#load(ref.path);
    const loaded = Object.assign(
      handle(
        workspace.root,
        () => Promise.resolve(workspace),
        () => workspace.git,
        this.#deps.worktreeHome,
        this.#deps.ensureDir
      ),
      { id: workspace.id, source: workspace.source }
    );
    Object.defineProperty(loaded, DISPOSE_EPHEMERAL_WORKSPACE, {
      enumerable: false,
      value: async () => {
        if (typeof workspace.remove === "function") {
          await workspace.remove().catch(() => workspace.close?.());
        } else if (typeof workspace.close === "function") {
          await workspace.close();
        }
      },
    });
    return loaded;
  }

  async inWorktree<T>(
    git: WorkspaceGit,
    options: WorktreeOptions,
    body: (worktree: WorkspaceWorktree) => Promise<T>
  ): Promise<T> {
    const { context, onWorktreeEvent } = this.#deps;
    const worktree = await git.worktree(options);
    const store = current.getStore();
    const ownRun =
      store !== undefined &&
      (context === undefined || store.bindings?.context === context);
    const runId =
      (ownRun ? store.scope?.id : undefined) ??
      ambient.currentWorkflow.get()?.id;
    const meta = {
      branch: worktree.branch,
      repository: worktree.repository,
      root: worktree.root,
      ...(runId === undefined ? {} : { runId }),
    };
    await onWorktreeEvent?.(
      worktreeEvent({ ...meta, owned: true, type: "worktree.created" })
    );
    let bodyFailed = false;
    try {
      const run = () =>
        withinDurableContext(
          [
            "workspace",
            git.root,
            "worktree",
            options.branch ?? options.base ?? "HEAD",
          ],
          () => body(worktree)
        );
      return ownRun
        ? await current.run({ ...store, cwd: worktree.root }, run)
        : await withinContext(context, run);
    } catch (error) {
      bodyFailed = true;
      throw error;
    } finally {
      let removed = false;
      if (bodyFailed) {
        removed = await worktree
          .remove()
          .then(() => true)
          .catch(() => false);
      } else {
        await worktree.remove();
        removed = true;
      }
      if (removed) {
        await onWorktreeEvent?.(
          worktreeEvent({ ...meta, owned: true, type: "worktree.removed" })
        );
      }
    }
  }

  scoped(_args?: ManagerArgs): ScopedWorkspaces {
    const manager = this;
    return {
      get current(): WorkspaceHandle {
        const env =
          current.getStore()?.environment ??
          ambient.currentWorkflow.get()?.environment;
        return env?.workspace ?? manager.current;
      },
      load: (ref) => this.load(ref),
    };
  }

  async close(): Promise<void> {
    await this.#deps.catalogue?.closeAll();
  }
}
