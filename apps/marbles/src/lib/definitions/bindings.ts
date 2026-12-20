import type { Exec } from "~/lib/commands";
import type {
  Agents,
  ExecutionConfig,
  Sandboxes,
  ScopedArtifacts,
  ScopedWorkspaces,
  WorkspaceWorktree,
} from "~/lib/definitions/types";
import type { WorktreeEvent } from "~/lib/events/source";
import type { AgentTurns } from "~/lib/managers/agents";
import type { Runs } from "~/lib/managers/runs";
import type { WorkspaceCatalogue } from "~/lib/managers/workspaces";
import type { ExecutionContext } from "~/lib/runs/context";
import type { RunEnvironment } from "~/lib/runs/environment";
import type { Frame, RunScope } from "~/lib/runs/scope";
import type { TriggerStore } from "~/lib/schedule/store";
import type { Log } from "~/lib/shared/log";

interface EnvironmentRequest {
  readonly adopt?: WorkspaceWorktree;
  readonly config?: ExecutionConfig;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly kind?: "step" | "workflow" | "connect";
  readonly legacyPath?: readonly string[];
  readonly name: string;
  readonly parent?: RunEnvironment;
  readonly path: readonly string[];
  readonly scope: RunScope;
}

export interface ManagerArgs {
  readonly frame: Frame;
  readonly scope: RunScope;
  readonly write: (value: unknown) => void;
}

export interface HostBindings {
  readonly catalogue?: WorkspaceCatalogue;
  readonly triggers?: TriggerStore;
}

export interface Bindings {
  readonly agents: (args: ManagerArgs) => Agents;
  readonly artifacts: (args: ManagerArgs) => ScopedArtifacts;
  readonly context?: ExecutionContext;
  readonly emitWorktreeEvent?: (event: WorktreeEvent) => Promise<void>;
  readonly environment?: (request: EnvironmentRequest) => RunEnvironment;
  readonly exec?: (args: ManagerArgs) => Exec;
  readonly host?: HostBindings;
  readonly log: Log;
  readonly resolveFeedMedia?: (path: string) => string;
  readonly root: string;
  readonly runs?: (args?: ManagerArgs) => Runs;
  readonly sandboxes: (args: ManagerArgs) => Sandboxes;
  readonly setupLog?: (run: {
    readonly id: string;
    readonly workflow: string;
  }) => Log;
  readonly turns?: (args?: ManagerArgs) => AgentTurns;
  readonly workspaces: (args: ManagerArgs) => ScopedWorkspaces;
}
