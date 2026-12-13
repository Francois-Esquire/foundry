export type WorkspaceScopeId = "all" | string;

export type RunStatusKind =
  | "running"
  | "waiting"
  | "complete"
  | "failed"
  | "queued";

export type LibraryKind = "agent" | "workflow" | "trigger" | "skill";

export interface LibraryRecentRun {
  readonly cost?: string;
  readonly elapsed: string;
  readonly id: string;
  readonly started: string;
  readonly status: RunStatusKind;
}

export interface ProtoLibraryItem {
  readonly description: string;
  readonly id: string;
  readonly kind: LibraryKind;
  readonly launchable: boolean;
  readonly model?: string;
  readonly name: string;
  readonly originLabel: string;
  readonly preview: readonly string[];
  readonly recentRuns: readonly LibraryRecentRun[];
  readonly schedule?: string;
  readonly scope: "global" | "workspace";
  readonly skills?: readonly string[];
  readonly status?: "watching" | "waiting" | "paused" | "failed";
  readonly workspaceId?: string;
  readonly workspaceName: string;
}
