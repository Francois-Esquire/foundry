import type { GitSnapshot } from "./source-adapter";

export interface WorktreeOptions {
  readonly base?: string;
  readonly branch?: string;
  readonly home?: string;
  readonly reuse?: boolean;
}

export interface WorkspaceGit {
  hasBranch(name: string): Promise<boolean>;
  head(): Promise<string>;
  isDirty(): Promise<boolean>;
  readonly root: string;
  status(): Promise<GitSnapshot>;
  withWorktree<T>(
    body: (worktree: WorkspaceWorktree) => Promise<T>
  ): Promise<T>;
  withWorktree<T>(
    options: WorktreeOptions,
    body: (worktree: WorkspaceWorktree) => Promise<T>
  ): Promise<T>;
  worktree(options?: WorktreeOptions): Promise<WorkspaceWorktree>;
  worktrees(): Promise<readonly WorkspaceWorktree[]>;
}

export interface WorkspaceWorktree extends WorkspaceGit {
  readonly branch: string | null;
  remove(): Promise<void>;
  readonly repository: string;
}
