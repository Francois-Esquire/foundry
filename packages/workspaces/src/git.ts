import type { GitSnapshot } from "./source-adapter";

export interface WorktreeOptions {
  readonly base: string;
  readonly branch?: string;
  readonly home?: string;
}

export interface WorkspaceGit {
  hasBranch(name: string): Promise<boolean>;
  readonly root: string;
  status(): Promise<GitSnapshot>;
  withWorktree<T>(
    options: WorktreeOptions,
    body: (worktree: WorkspaceWorktree) => Promise<T>
  ): Promise<T>;
  worktree(options: WorktreeOptions): Promise<WorkspaceWorktree>;
  worktrees(): Promise<readonly WorkspaceWorktree[]>;
}

export interface WorkspaceWorktree extends WorkspaceGit {
  readonly branch: string | null;
  remove(): Promise<void>;
  readonly repository: string;
}
