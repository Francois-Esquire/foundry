import type { WorkspaceRegistry } from "~/database/workspaces";
import type { WorkspaceSummary } from "~/model/connection";
import { type CommandHandlers, DaemonCommandError } from "~/process/contract";
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  type SetupDraftParams,
} from "~/process/contract-schemas";
import {
  resolveWorkspace,
  type WorkspaceInventoryEntry,
} from "~/process/resolve";
import type { WorkspaceRecord } from "~/state/workspace";

interface HostedWorkspace {
  readonly summary: WorkspaceSummary;
}

interface WorkspaceLifecycleCommandDeps<T extends HostedWorkspace> {
  attach(
    source: string,
    setup?: SetupDraftParams,
    root?: string
  ): Promise<WorkspaceSummary>;
  detach(id: string): Promise<void>;
  readonly hosted: ReadonlyMap<string, T>;
  readonly registry: Pick<WorkspaceRegistry, "read">;
  reload(id: string): Promise<void>;
}

interface WorkspaceReadCommandDeps {
  readonly hosted: ReadonlyMap<string, WorkspaceSummary>;
  readonly registry: Pick<WorkspaceRegistry, "list" | "read">;
  readonly stateRoot: string;
}

type WorkspaceLifecycleCommandHandlers = Pick<
  CommandHandlers,
  "workspaces.attach" | "workspaces.detach" | "workspaces.reload"
>;

type WorkspaceReadCommandHandlers = Pick<
  CommandHandlers,
  "workspaces.get" | "workspaces.list" | "workspaces.resolve"
>;

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function compareWorkspaceSummaries(
  a: WorkspaceSummary,
  b: WorkspaceSummary
): number {
  return compareStrings(a.root, b.root) || compareStrings(a.id, b.id);
}

export function recordedSummary(
  record: Pick<WorkspaceRecord, "config" | "id" | "root">
): WorkspaceSummary {
  return {
    config: record.config,
    id: record.id,
    root: record.root,
    state: "stopped",
  };
}

export async function requireHostedWorkspace<T>(
  id: string,
  hosted: ReadonlyMap<string, T>,
  registry: Pick<WorkspaceRegistry, "read">
): Promise<T> {
  const workspace = hosted.get(id);
  if (workspace !== undefined) {
    return workspace;
  }
  const recorded = await registry.read(id);
  if (recorded === undefined) {
    throw new DaemonCommandError("not_found", `no workspace "${id}" is known`);
  }
  throw new DaemonCommandError("not_hosted", `no workspace "${id}" is hosted`, {
    hint: `Run \`marbles start\` in ${recorded.root}.`,
  });
}

export function workspaceLifecycleCommands<T extends HostedWorkspace>(
  deps: WorkspaceLifecycleCommandDeps<T>
): WorkspaceLifecycleCommandHandlers {
  return {
    async "workspaces.attach"({ root, setup, source }) {
      return await deps.attach(source, setup, root);
    },
    async "workspaces.detach"({ id }) {
      if (!deps.hosted.has(id)) {
        await requireHostedWorkspace(id, deps.hosted, deps.registry);
      }
      await deps.detach(id);
      return null;
    },
    async "workspaces.reload"({ id }) {
      const workspace =
        deps.hosted.get(id) ??
        (await requireHostedWorkspace(id, deps.hosted, deps.registry));
      await deps.reload(id);
      return workspace.summary;
    },
  };
}

export function workspaceReadCommands(
  deps: WorkspaceReadCommandDeps
): WorkspaceReadCommandHandlers {
  return {
    async "workspaces.get"({ id }) {
      const live = deps.hosted.get(id);
      if (live !== undefined) {
        return { item: live };
      }
      const recorded = await deps.registry.read(id);
      if (recorded !== undefined) {
        return { item: recordedSummary(recorded) };
      }
      throw new DaemonCommandError(
        "not_found",
        `no workspace "${id}" is known`
      );
    },
    async "workspaces.list"({ cursor = 0, hostedOnly, limit }) {
      const entries = new Map<string, WorkspaceSummary>();
      if (!hostedOnly) {
        for (const record of await deps.registry.list()) {
          entries.set(record.id, recordedSummary(record));
        }
      }
      for (const summary of deps.hosted.values()) {
        entries.set(summary.id, summary);
      }
      const all = [...entries.values()].sort(compareWorkspaceSummaries);
      const pageSize = Math.min(limit ?? DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
      const end = cursor + pageSize;
      return {
        items: all.slice(cursor, end),
        ...(end < all.length ? { nextCursor: end } : {}),
        total: all.length,
      };
    },
    async "workspaces.resolve"(input) {
      const entries = new Map<string, WorkspaceInventoryEntry>();
      for (const record of await deps.registry.list()) {
        entries.set(record.id, {
          config: record.config,
          hosted: false,
          id: record.id,
          root: record.root,
          state: "stopped",
        });
      }
      for (const summary of deps.hosted.values()) {
        entries.set(summary.id, {
          config: summary.config,
          hosted: true,
          id: summary.id,
          root: summary.root,
          state: summary.state,
        });
      }
      const resolved = resolveWorkspace([...entries.values()], {
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.roots === undefined ? {} : { roots: input.roots }),
        ...(input.selector === undefined ? {} : { selector: input.selector }),
        ...(input.source === undefined ? {} : { source: input.source }),
        stateRoot: deps.stateRoot,
      });
      if (!resolved.ok) {
        throw new DaemonCommandError(
          resolved.error.code,
          resolved.error.message,
          {
            ...(resolved.error.candidates === undefined
              ? {}
              : { candidates: resolved.error.candidates }),
            ...(resolved.error.hint === undefined
              ? {}
              : { hint: resolved.error.hint }),
          }
        );
      }
      return { workspace: resolved.workspace };
    },
  };
}
