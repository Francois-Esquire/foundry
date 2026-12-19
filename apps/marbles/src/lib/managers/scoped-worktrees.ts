import type {
  WorkspaceGit,
  WorkspaceWorktree,
  WorktreeOptions,
} from "~/lib/definitions/types";

type ScopedWorktreeBody = (worktree: WorkspaceWorktree) => Promise<unknown>;

export const scopedWorktrees = new WeakMap<
  WorkspaceGit,
  (options: WorktreeOptions, body: ScopedWorktreeBody) => Promise<unknown>
>();

export function runInWorktree<T>(
  git: WorkspaceGit,
  options: WorktreeOptions,
  body: (worktree: WorkspaceWorktree) => Promise<T>
): Promise<T> {
  const scoped = scopedWorktrees.get(git);
  if (scoped === undefined) {
    throw new Error("runInWorktree: this git handle is not a workspace's");
  }
  return scoped(options, body as ScopedWorktreeBody) as Promise<T>;
}
