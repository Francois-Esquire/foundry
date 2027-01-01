import { DatabaseProviderStore } from "~/database/providers";
import type { StoreDatabase } from "~/database/types";
import type { WorkspaceRegistry } from "~/database/workspaces";
import type { ProviderStore } from "~/lib/providers/store";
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
import type { WorkspaceRecord } from "~/storage/workspace";

interface WorkspaceLifecycleCommandDeps {
  attach(
    source: string,
    setup?: SetupDraftParams,
    root?: string,
    exactSource?: boolean,
    triggers?: boolean
  ): Promise<WorkspaceSummary>;
  detach(id: string): Promise<void>;
  readonly hosted: ReadonlyMap<string, WorkspaceSummary>;
  readonly registry: Pick<WorkspaceRegistry, "read">;
  reload(id: string): Promise<WorkspaceSummary>;
}

interface WorkspaceReadCommandDeps {
  readonly database: StoreDatabase;
  readonly hosted: ReadonlyMap<string, WorkspaceSummary>;
  readonly marblesDir: string;
  readonly registry: Pick<WorkspaceRegistry, "list" | "read">;
  readonly workspacesDir?: string;
}

async function workspaceInventory(
  deps: Pick<WorkspaceReadCommandDeps, "hosted" | "registry">
): Promise<WorkspaceInventoryEntry[]> {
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
  return [...entries.values()];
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

export function workspaceLifecycleCommands(
  deps: WorkspaceLifecycleCommandDeps
): WorkspaceLifecycleCommandHandlers {
  return {
    async "workspaces.attach"({ exactSource, root, setup, source, triggers }) {
      return await deps.attach(source, setup, root, exactSource, triggers);
    },
    async "workspaces.detach"({ id }) {
      if (!deps.hosted.has(id)) {
        await requireHostedWorkspace(id, deps.hosted, deps.registry);
      }
      await deps.detach(id);
      return null;
    },
    async "workspaces.reload"({ id }) {
      if (!deps.hosted.has(id)) {
        await requireHostedWorkspace(id, deps.hosted, deps.registry);
      }
      return await deps.reload(id);
    },
  };
}

type KeptProviders = Awaited<ReturnType<ProviderStore["read"]>>;

async function readProviderConfigurations(
  database: StoreDatabase
): Promise<KeptProviders | undefined> {
  try {
    return await new DatabaseProviderStore({ database }).read();
  } catch {
    return undefined;
  }
}

function warningsForWorkspace(
  kept: KeptProviders | undefined,
  workspaceId: string
): readonly string[] {
  if (kept === undefined) {
    return [];
  }
  const hasEnabledMachine = (kept.machine?.providers ?? []).some(
    (entry) => entry.enabled
  );
  if (hasEnabledMachine) {
    return [];
  }
  const hasEnabledWorkspace = (
    kept.workspace(workspaceId)?.providers ?? []
  ).some((entry) => entry.enabled);
  return hasEnabledWorkspace ? [] : ["no_providers_configured"];
}

function attachWarnings(
  summary: WorkspaceSummary,
  kept: KeptProviders | undefined
): WorkspaceSummary {
  const warnings = warningsForWorkspace(kept, summary.id);
  if (warnings.length === 0) {
    return summary;
  }
  return { ...summary, warnings };
}

export function workspaceReadCommands(
  deps: WorkspaceReadCommandDeps
): WorkspaceReadCommandHandlers {
  return {
    async "workspaces.get"({ id }) {
      const live = deps.hosted.get(id);
      if (live !== undefined) {
        return {
          item: attachWarnings(
            live,
            await readProviderConfigurations(deps.database)
          ),
        };
      }
      const recorded = await deps.registry.read(id);
      if (recorded !== undefined) {
        return {
          item: attachWarnings(
            recordedSummary(recorded),
            await readProviderConfigurations(deps.database)
          ),
        };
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
      const page = all.slice(cursor, end);
      const kept =
        page.length === 0
          ? undefined
          : await readProviderConfigurations(deps.database);
      return {
        items: page.map((item) => attachWarnings(item, kept)),
        ...(end < all.length ? { nextCursor: end } : {}),
        total: all.length,
      };
    },
    async "workspaces.resolve"(input) {
      const entries = await workspaceInventory(deps);
      const resolved = resolveWorkspace(entries, {
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        marblesDir: deps.marblesDir,
        ...(input.roots === undefined ? {} : { roots: input.roots }),
        ...(input.selector === undefined ? {} : { selector: input.selector }),
        ...(input.source === undefined ? {} : { source: input.source }),
        ...(deps.workspacesDir === undefined
          ? {}
          : { workspacesDir: deps.workspacesDir }),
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
