import type { GitSnapshot } from "./source-adapter";

export interface WorktreeOptions {
  readonly base?: string;
  readonly branch?: string;
  readonly home?: string;
  readonly reuse?: boolean;
}

export interface OpenWorktreeOptions {
  readonly sameRepository?: boolean;
}

export interface WorkspaceGit {
  hasBranch(name: string): Promise<boolean>;
  head(): Promise<string>;
  isDirty(): Promise<boolean>;
  openWorktree(
    path: string,
    options?: OpenWorktreeOptions
  ): Promise<WorkspaceWorktree>;
  readonly root: string;
  status(): Promise<GitSnapshot>;
  withWorktree<T>(
    options: WorktreeOptions,
    body: (worktree: WorkspaceWorktree) => Promise<T>
  ): Promise<T>;
  worktree(options?: WorktreeOptions): Promise<WorkspaceWorktree>;
  worktrees(): Promise<readonly WorkspaceWorktree[]>;
}

export interface WorktreeRemoveOptions {
  readonly force?: boolean;
}

export interface WorkspaceWorktree extends WorkspaceGit, AsyncDisposable {
  readonly branch: string | null;
  remove(options?: WorktreeRemoveOptions): Promise<void>;
  readonly repository: string;
  [Symbol.asyncDispose](): Promise<void>;
}
