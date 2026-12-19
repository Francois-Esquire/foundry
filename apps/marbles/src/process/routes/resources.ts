import type { SessionRecord } from "@foundry/agents/session";
import { agentSessions } from "@foundry/agents/store/tables";
import { type Artifact, Artifacts } from "@foundry/artifacts";
import { blobFiles } from "@foundry/artifacts/node";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import { artifacts as artifactRows } from "@foundry/artifacts/store/tables";
import { storableText } from "@foundry/lib/sqlite";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { queueRuns } from "@foundry/queue/store/tables";
import type { ContainerRow } from "@foundry/sandbox";
import { sandboxContainers } from "@foundry/sandbox/store/tables";
import {
  type Task,
  TaskError,
  type TaskId,
  type TaskNode,
  type TaskRelations,
  Tasks,
} from "@foundry/tasks";
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite";
import { tasks as taskTable } from "@foundry/tasks/store/tables";
import { and, eq, sql } from "drizzle-orm";
import { asBusy } from "~/database/busy";
import { readExecution } from "~/database/executions";
import { artifactBlobs } from "~/database/local-artifacts";
import {
  artifactRecords,
  sandboxRecords,
  sessionRecords,
} from "~/database/resource-records";
import { ALL_WORKSPACES, ResourceView } from "~/database/resources";
import { DatabaseSessionStore } from "~/database/sessions";
import { readToolOutputsFromDatabase } from "~/database/tool-outputs";
import type { StoreDatabase } from "~/database/types";
import type { WorkspaceRegistry } from "~/database/workspaces";
import {
  durableRunInfo,
  matchesRunQuery,
  runSummaryFromRecord,
} from "~/lib/runs/projection";
import { isRunId, type RunRecord, readRun, readRuns } from "~/lib/runs/records";
import type {
  RunInfo,
  RunListQuery,
  RunPage,
  WorkspaceSummary,
} from "~/model/connection";
import { RunNotFoundError } from "~/model/errors";
import { type CommandHandlers, DaemonCommandError } from "~/process/contract";
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from "~/process/contract-schemas";
import { RemoteError } from "~/process/protocol";

interface LiveRunHost {
  getRun(runId: string): Promise<RunInfo>;
  listRuns(query?: RunListQuery): Promise<RunPage>;
}

interface ResourceCommandDeps {
  readonly acceptWorkspace: (id: string) => boolean;
  readonly artifacts: string;
  readonly database: StoreDatabase;
  readonly getHost: (id: string) => LiveRunHost | undefined;
  readonly hosted: ReadonlyMap<string, WorkspaceSummary>;
  readonly registry: Pick<WorkspaceRegistry, "list" | "read">;
}

type ResourceCommandHandlers = Pick<
  CommandHandlers,
  | "artifacts.get"
  | "artifacts.list"
  | "artifacts.read"
  | "runs.get"
  | "runs.list"
  | "sandboxes.get"
  | "sandboxes.list"
  | "sessions.get"
  | "sessions.list"
  | "sessions.toolOutputs"
  | "tasks.dependencies"
  | "tasks.get"
  | "tasks.list"
  | "tasks.ready"
>;

interface WorkspaceRef {
  readonly id: string;
  readonly root: string;
}

interface LocateKindMap {
  readonly artifact: Artifact;
  readonly sandbox: ContainerRow;
  readonly session: SessionRecord;
}

const FALLBACK_ERROR_CODES = new Set(["not_found", "not_hosted", "not_ready"]);

function errorCodeOf(error: unknown): string | undefined {
  if (
    error instanceof DaemonCommandError ||
    error instanceof RemoteError ||
    error instanceof RunNotFoundError
  ) {
    return error.code;
  }
  return undefined;
}

function uniqueMatch<T>(
  kind: string,
  id: string,
  matches: readonly { readonly value: T; readonly workspaceId: string }[],
  workspaces: ReadonlyMap<string, WorkspaceRef>
): { readonly value: T; readonly workspaceId: string } {
  const [sole] = matches;
  if (matches.length === 1 && sole !== undefined) {
    return sole;
  }
  if (matches.length === 0) {
    throw new DaemonCommandError("not_found", `${kind} "${id}" not found`);
  }
  throw new DaemonCommandError(
    "ambiguous_resource",
    `${kind} "${id}" exists in ${String(matches.length)} workspaces`,
    {
      candidates: matches.map(({ workspaceId }) => ({
        id: workspaceId,
        root: workspaces.get(workspaceId)?.root ?? workspaceId,
      })),
      hint: "Pass an explicit workspace ID to disambiguate.",
    }
  );
}

function encodedContent(bytes: Uint8Array): {
  readonly content: string;
  readonly encoding: "base64" | "utf8";
} {
  try {
    return {
      content: new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes),
      encoding: "utf8",
    };
  } catch {
    return {
      content: Buffer.from(bytes).toString("base64"),
      encoding: "base64",
    };
  }
}

function pageSizeOf(limit: number | undefined): number {
  return Math.min(limit ?? DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
}

function paginate<T>(
  items: readonly T[],
  cursor = 0,
  limit?: number
): {
  readonly items: T[];
  readonly nextCursor?: number;
  readonly total: number;
} {
  const end = cursor + pageSizeOf(limit);
  return {
    items: items.slice(cursor, end),
    ...(end < items.length ? { nextCursor: end } : {}),
    total: items.length,
  };
}

function commandError(
  code: ConstructorParameters<typeof DaemonCommandError>[0],
  message: string,
  cause: unknown
): DaemonCommandError {
  return new DaemonCommandError(code, message, { cause });
}

async function runTaskRead<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await asBusy(work);
  } catch (error) {
    if (error instanceof TaskError) {
      throw commandError(error.code, error.message, error);
    }
    throw error;
  }
}

export function resourceCommands(
  deps: ResourceCommandDeps
): ResourceCommandHandlers {
  const {
    acceptWorkspace,
    artifacts: artifactsDir,
    database,
    getHost,
    hosted,
    registry,
  } = deps;

  async function taskScope(id: string): Promise<string | undefined> {
    const rows = await asBusy(() =>
      database
        .select({ scope: taskTable.scope })
        .from(taskTable)
        .where(eq(taskTable.id, id as TaskId))
        .limit(1)
    );
    return rows[0]?.scope;
  }

  async function knownWorkspaces(): Promise<Map<string, WorkspaceRef>> {
    const map = new Map<string, WorkspaceRef>();
    for (const record of await registry.list()) {
      if (acceptWorkspace(record.id)) {
        map.set(record.id, { id: record.id, root: record.root });
      }
    }
    for (const summary of hosted.values()) {
      if (acceptWorkspace(summary.id)) {
        map.set(summary.id, { id: summary.id, root: summary.root });
      }
    }
    return map;
  }

  async function runScopes(id: string): Promise<string[]> {
    if (!isRunId(id)) {
      return [];
    }
    const rows = await asBusy(() =>
      database
        .selectDistinct({ scope: queueRuns.scope })
        .from(queueRuns)
        .where(eq(queueRuns.id, id))
    );
    return rows.map((row) => row.scope);
  }

  function viewFor(workspace?: string): ResourceView {
    return new ResourceView({
      database,
      scope: workspace === undefined ? ALL_WORKSPACES : { workspace },
    });
  }

  function tasksFor(scope: string): Tasks {
    return new Tasks({ store: new SqliteTaskStore({ database, scope }) });
  }

  async function resourceScopes(
    kind: keyof LocateKindMap,
    id: string
  ): Promise<string[]> {
    if (!storableText(id)) {
      return [];
    }
    const tables = {
      artifact: artifactRows,
      sandbox: sandboxContainers,
      session: agentSessions,
    } as const;
    const table = tables[kind];
    const visible =
      kind === "sandbox"
        ? sql`instr(${sandboxContainers.scope}, char(31)) = 0`
        : undefined;
    const rows = await asBusy(() =>
      database
        .selectDistinct({ scope: table.scope })
        .from(table)
        .where(and(visible, eq(table.id, id)))
    );
    return rows.map((row) => row.scope);
  }

  async function locate<K extends keyof LocateKindMap>(
    kind: K,
    id: string,
    workspace?: string
  ): Promise<{
    readonly value: LocateKindMap[K];
    readonly workspaceId: string;
  }> {
    const label = `${kind.slice(0, 1).toUpperCase()}${kind.slice(1)}`;
    let scope = workspace;
    if (scope === undefined) {
      const scopes = (await resourceScopes(kind, id)).filter((entry) =>
        acceptWorkspace(entry)
      );
      const match = uniqueMatch(
        label,
        id,
        scopes.map((entry) => ({ value: entry, workspaceId: entry })),
        await knownWorkspaces()
      );
      scope = match.workspaceId;
    }
    const readers: {
      readonly [P in keyof LocateKindMap]: (
        owner: string
      ) => Promise<readonly LocateKindMap[P][]>;
    } = {
      artifact: (owner) => artifactRecords(database, owner, id),
      sandbox: (owner) => sandboxRecords(database, owner, id),
      session: (owner) => sessionRecords(database, owner, id),
    };
    const [found] = await asBusy(() => readers[kind](scope));
    if (found === undefined || !acceptWorkspace(scope)) {
      throw new DaemonCommandError("not_found", `${label} "${id}" not found`);
    }
    return { value: found, workspaceId: scope };
  }

  async function getRunInWorkspace(id: string, workspace: string) {
    const queue = makeSqliteQueueStore({ database, scope: workspace });
    const host = getHost(workspace);
    if (host !== undefined) {
      try {
        const info = await host.getRun(id);
        const record = await asBusy(() => readRun(queue, id));
        return {
          item: { ...info, workspaceId: workspace },
          ...(record === null ? {} : { record }),
        };
      } catch (error) {
        const code = errorCodeOf(error);
        if (code === undefined || !FALLBACK_ERROR_CODES.has(code)) {
          throw error;
        }
      }
    }
    const [record, execution] = await asBusy(async () => [
      await readRun(queue, id),
      await readExecution(database, id, workspace),
    ]);
    const info = durableRunInfo(id, record, execution);
    if (info === undefined) {
      throw new DaemonCommandError("not_found", `Run "${id}" not found`);
    }
    return {
      item: { ...info, workspaceId: workspace },
      ...(record === null ? {} : { record }),
    };
  }

  function assertAcceptedWorkspace(workspace: string | undefined): void {
    if (workspace !== undefined && !acceptWorkspace(workspace)) {
      throw new DaemonCommandError(
        "not_found",
        `Workspace "${workspace}" not found`
      );
    }
  }

  async function collectTasksInScope<
    T,
    Q extends { readonly cursor?: number; readonly limit?: number },
  >(
    scope: string,
    rest: Omit<Q, "cursor" | "limit">,
    readScope: (
      tasks: Tasks,
      effectiveQuery: Q
    ) => Promise<{
      readonly items: readonly T[];
      readonly nextCursor?: number;
    }>
  ): Promise<{ readonly task: T; readonly workspaceId: string }[]> {
    const collected: { readonly task: T; readonly workspaceId: string }[] = [];
    let pageCursor: number | undefined;
    for (;;) {
      const page = await runTaskRead(() =>
        readScope(tasksFor(scope), {
          ...rest,
          ...(pageCursor === undefined ? {} : { cursor: pageCursor }),
          limit: MAX_LIST_LIMIT,
        } as Q)
      );
      for (const task of page.items) {
        collected.push({ task, workspaceId: scope });
      }
      if (page.nextCursor === undefined) {
        return collected;
      }
      pageCursor = page.nextCursor;
    }
  }

  async function listTasksAcrossWorkspaces<
    T extends { readonly createdAt: number },
    Q extends { readonly cursor?: number; readonly limit?: number },
  >(
    workspace: string | undefined,
    query: Q | undefined,
    readScope: (
      tasks: Tasks,
      effectiveQuery: Q
    ) => Promise<{
      readonly items: readonly T[];
      readonly nextCursor?: number;
      readonly total?: number;
    }>
  ) {
    assertAcceptedWorkspace(workspace);
    const limit = pageSizeOf(query?.limit);
    if (workspace !== undefined) {
      const page = await runTaskRead(() =>
        readScope(tasksFor(workspace), { ...query, limit } as Q)
      );
      return {
        items: page.items.map((task) => ({ task, workspaceId: workspace })),
        ...(page.nextCursor === undefined
          ? {}
          : { nextCursor: page.nextCursor }),
        total: page.total ?? page.items.length,
      };
    }
    const workspaces = await knownWorkspaces();
    const { cursor, limit: _limit, ...rest } = query ?? {};
    const items: { readonly task: T; readonly workspaceId: string }[] = [];
    for (const scope of workspaces.keys()) {
      items.push(
        ...(await collectTasksInScope(
          scope,
          rest as Omit<Q, "cursor" | "limit">,
          readScope
        ))
      );
    }
    items.sort((a, b) => a.task.createdAt - b.task.createdAt);
    return paginate(items, cursor ?? 0, limit);
  }

  return {
    async "artifacts.get"({ id, include = [], workspace }) {
      assertAcceptedWorkspace(workspace);
      const match = await locate("artifact", id, workspace);
      const files = await viewFor(match.workspaceId).artifactFiles(
        match.value.contentId,
        match.workspaceId,
        { blobs: include.includes("blobs") }
      );
      return {
        files: [...files],
        item: { artifact: match.value, workspaceId: match.workspaceId },
      };
    },
    async "artifacts.list"({ cursor, limit, workspace }) {
      assertAcceptedWorkspace(workspace);
      const shown = (await viewFor(workspace).artifacts()).filter((entry) =>
        acceptWorkspace(entry.workspaceId)
      );
      return paginate(
        shown.map((entry) => ({
          artifact: entry.value,
          workspaceId: entry.workspaceId,
        })),
        cursor,
        limit
      );
    },
    async "artifacts.read"({ id, path, workspace }) {
      assertAcceptedWorkspace(workspace);
      const { value: artifact, workspaceId } = await locate(
        "artifact",
        id,
        workspace
      );
      const { contentId } = artifact;
      const store = new SqliteArtifactStore({ database, scope: workspaceId });
      const file =
        contentId === null
          ? null
          : await asBusy(() =>
              new Artifacts({
                files: blobFiles(artifactBlobs(artifactsDir, workspaceId)),
                store,
              }).readFile(contentId, path)
            );
      if (file === null) {
        const content =
          contentId === null
            ? null
            : await asBusy(() => store.getContent(contentId));
        const paths = Object.entries(content?.tree ?? {})
          .filter(([, node]) => node.type === "file")
          .map(([filePath]) => filePath);
        throw new DaemonCommandError(
          "not_found",
          `artifact "${id}" has no file "${path}"`,
          {
            hint:
              paths.length === 0
                ? "it has no files"
                : `files: ${paths.join(", ")}`,
          }
        );
      }
      return { ...encodedContent(file.blob), id, path, workspaceId };
    },
    async "runs.get"({ id, workspace }) {
      assertAcceptedWorkspace(workspace);
      if (workspace !== undefined) {
        return await getRunInWorkspace(id, workspace);
      }
      const workspaces = await knownWorkspaces();
      const scopes = (await runScopes(id)).filter((scope) =>
        acceptWorkspace(scope)
      );
      const match = uniqueMatch(
        "Run",
        id,
        scopes.map((scope) => ({ value: scope, workspaceId: scope })),
        workspaces
      );
      return await getRunInWorkspace(id, match.workspaceId);
    },
    async "runs.list"({ includeTrace = false, query, workspace }) {
      assertAcceptedWorkspace(workspace);
      const limit = pageSizeOf(query?.limit);
      const host = workspace === undefined ? undefined : getHost(workspace);
      if (
        workspace !== undefined &&
        !includeTrace &&
        host !== undefined &&
        (hosted.size === 0 || hosted.get(workspace)?.state === "ready")
      ) {
        const page = await host.listRuns({ ...query, limit });
        return {
          items: page.items.map((item) => ({
            ...item,
            workspaceId: workspace,
          })),
          ...(page.nextCursor === undefined
            ? {}
            : { nextCursor: page.nextCursor }),
          total: page.total,
        };
      }
      const workspaces = await knownWorkspaces();
      const scopes =
        workspace === undefined ? [...workspaces.keys()] : [workspace];
      const records: {
        readonly record: RunRecord;
        readonly workspaceId: string;
      }[] = [];
      for (const scope of scopes) {
        const queue = makeSqliteQueueStore({ database, scope });
        for (const record of await asBusy(() => readRuns(queue))) {
          records.push({ record, workspaceId: scope });
        }
      }
      records.sort(
        (a, b) => b.record.timestamps.createdAt - a.record.timestamps.createdAt
      );
      const filtered = records
        .map(({ record, workspaceId }) =>
          runSummaryFromRecord(record, workspaceId, includeTrace)
        )
        .filter((item) => matchesRunQuery(item, query));
      return paginate(filtered, query?.cursor ?? 0, limit);
    },
    async "sandboxes.get"({ id, workspace }) {
      assertAcceptedWorkspace(workspace);
      const match = await locate("sandbox", id, workspace);
      return {
        item: { sandbox: match.value, workspaceId: match.workspaceId },
      };
    },
    async "sandboxes.list"({ cursor, limit, workspace }) {
      assertAcceptedWorkspace(workspace);
      const shown = (await viewFor(workspace).sandboxes()).filter((entry) =>
        acceptWorkspace(entry.workspaceId)
      );
      return paginate(
        shown.map((entry) => ({
          sandbox: entry.value,
          workspaceId: entry.workspaceId,
        })),
        cursor,
        limit
      );
    },
    async "sessions.get"({ id, workspace }) {
      assertAcceptedWorkspace(workspace);
      const match = await locate("session", id, workspace);
      const tally = (
        await asBusy(() =>
          new DatabaseSessionStore({
            database,
            scope: match.workspaceId,
          }).messageTallies([id])
        )
      ).get(id);
      return {
        item: {
          messages: tally?.messages ?? 0,
          session: match.value,
          summarized: Boolean(tally?.summarized),
          workspaceId: match.workspaceId,
        },
      };
    },
    async "sessions.list"({ cursor, limit, workspace }) {
      assertAcceptedWorkspace(workspace);
      const view = viewFor(workspace);
      const sessions = (await asBusy(() => view.sessions())).filter((entry) =>
        acceptWorkspace(entry.workspaceId)
      );
      const page = paginate(sessions, cursor, limit);
      const tallies = await asBusy(() =>
        view.messageTallies(page.items.map(({ ref }) => ref.id))
      );
      return {
        items: page.items.map((entry) => {
          const tally = tallies.get(entry.ref.id);
          return {
            messages: tally?.messages ?? 0,
            session: entry.value,
            summarized: Boolean(tally?.summarized),
            workspaceId: entry.workspaceId,
          };
        }),
        ...(page.nextCursor === undefined
          ? {}
          : { nextCursor: page.nextCursor }),
        total: page.total,
      };
    },
    async "sessions.toolOutputs"({ sessionId, toolCallIds, workspace }) {
      assertAcceptedWorkspace(workspace);
      const outputs = await readToolOutputsFromDatabase(
        database,
        workspace,
        sessionId,
        toolCallIds
      );
      return { outputs: { ...outputs } };
    },
    async "tasks.dependencies"({ id, workspace }) {
      assertAcceptedWorkspace(workspace);
      const actualScope = await taskScope(id);
      const scope = workspace ?? actualScope;
      if (scope === undefined || !acceptWorkspace(scope)) {
        throw new DaemonCommandError("not_found", `Task "${id}" not found`);
      }
      const relations = await runTaskRead(() =>
        tasksFor(scope).dependencies(id)
      );
      return {
        dependents: [...relations.dependents],
        dependsOn: [...relations.dependsOn],
        workspaceId: actualScope ?? scope,
      };
    },
    async "tasks.get"({ depth, id, relations, workspace }) {
      assertAcceptedWorkspace(workspace);
      const depthOpts = depth === undefined ? {} : { depth };
      const actualScope = await taskScope(id);
      const scope = workspace ?? actualScope;
      if (scope === undefined || !acceptWorkspace(scope)) {
        throw new DaemonCommandError("not_found", `Task "${id}" not found`);
      }
      const found = await runTaskRead(() => {
        const tasks = tasksFor(scope);
        return relations
          ? tasks.getWithRelations(id, depthOpts)
          : tasks.get(id, depthOpts);
      });
      if (found === null) {
        throw new DaemonCommandError("not_found", `Task "${id}" not found`);
      }
      const { dependents, dependsOn, ...task } = found as TaskNode &
        Partial<TaskRelations>;
      return {
        item: {
          ...(dependents === undefined ? {} : { dependents: [...dependents] }),
          ...(dependsOn === undefined ? {} : { dependsOn: [...dependsOn] }),
          task,
          workspaceId: actualScope ?? scope,
        },
      };
    },
    "tasks.list"({ query, workspace }) {
      return listTasksAcrossWorkspaces<TaskNode, NonNullable<typeof query>>(
        workspace,
        query,
        (tasks, effectiveQuery) => tasks.list(effectiveQuery)
      );
    },
    "tasks.ready"({ query, workspace }) {
      return listTasksAcrossWorkspaces<Task, NonNullable<typeof query>>(
        workspace,
        query,
        (tasks, effectiveQuery) => tasks.ready(effectiveQuery)
      );
    },
  };
}
