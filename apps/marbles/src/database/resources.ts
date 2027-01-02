import type { SessionRecord } from "@foundry/agents/session";
import type { MessageTally } from "@foundry/agents/store/sqlite";
import type { Artifact } from "@foundry/artifacts";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import type { Page, PageInput } from "@foundry/core/pagination";
import {
  collectPages,
  MAX_PAGE_LIMIT,
  pageLimit,
  sliceRanked,
} from "@foundry/lib/pagination";
import type { ContainerRow } from "@foundry/sandbox";
import {
  type DepthOptions,
  type TaskNode,
  type TaskQuery,
  taskId,
} from "@foundry/tasks";
import { getTask, listTaskPage } from "@foundry/tasks/store/sqlite";
import { asBusy } from "~/database/busy";
import {
  artifactRecords,
  recordCount,
  recordWorkspaces,
  sandboxRecords,
  sessionRecords,
} from "~/database/resource-records";
import { type RunResource, runRecords } from "~/database/resource-runs";
import { DatabaseSessionStore } from "~/database/sessions";
import type { StoreDatabase } from "~/database/types";
import type { ResourceKind, ResourceRef } from "~/lib/definitions/resources";
import type { RunFilter } from "~/lib/runs/resource";
import type { WorkspaceRecord } from "~/storage/workspace";
import type { WorkspaceRegistry } from "~/storage/workspaces";

export type { RunResource } from "~/database/resource-runs";
export const ALL_WORKSPACES = "all";
export type ViewScope = { readonly workspace: string } | typeof ALL_WORKSPACES;

type AttributedKind = Exclude<ResourceKind, "workspace">;
type Attribution = Record<AttributedKind, string> & { workspace: null };

export interface Shown<T, K extends ResourceKind = ResourceKind> {
  readonly ref: ResourceRef<K>;
  readonly value: T;
  readonly workspaceId: Attribution[K];
}

export interface ArtifactFile {
  readonly blob?: string | null;
  readonly path: string;
}

export interface ResourceViewOptions {
  readonly database: StoreDatabase;
  readonly registry?: Pick<WorkspaceRegistry, "list" | "read">;
  readonly scope?: ViewScope;
}

interface Values {
  artifact: Artifact;
  run: RunResource;
  sandbox: ContainerRow;
  session: SessionRecord;
  task: TaskNode;
  workspace: Omit<WorkspaceRecord, "hosted">;
}

interface Queries {
  artifact: PageInput<number>;
  run: PageInput<number> & RunFilter;
  sandbox: PageInput<number>;
  session: PageInput<number>;
  task: TaskQuery;
  workspace: PageInput<number>;
}

interface GetOptions {
  artifact: undefined;
  run: undefined;
  sandbox: undefined;
  session: undefined;
  task: DepthOptions | undefined;
  workspace: undefined;
}

export type StoredResource<K extends ResourceKind> = Shown<Values[K], K>;
interface Reader<K extends ResourceKind> {
  get(
    id: string,
    options?: GetOptions[K]
  ): Promise<StoredResource<K> | undefined>;
  list(
    query: Queries[K],
    limit?: number
  ): Promise<Page<StoredResource<K>, number>>;
}

function shown<K extends ResourceKind>(
  kind: K,
  workspaceId: Attribution[K],
  value: Values[K]
): StoredResource<K> {
  return { ref: { id: value.id, kind }, value, workspaceId };
}

function workspaceItem({
  hosted: _hosted,
  ...record
}: WorkspaceRecord): StoredResource<"workspace"> {
  return shown("workspace", null, record);
}

export class ResourceView {
  readonly scope: ViewScope;
  readonly #database: StoreDatabase;
  readonly #readers: { [K in ResourceKind]: Reader<K> };

  constructor(options: ResourceViewOptions) {
    const { database, scope = ALL_WORKSPACES } = options;
    this.scope = scope;
    this.#database = database;
    const { registry } = options;
    const workspace = async (id: string) => {
      if (scope !== ALL_WORKSPACES && id !== scope.workspace) {
        return;
      }
      const value = await registry?.read(id);
      return value ? workspaceItem(value) : undefined;
    };
    this.#readers = {
      artifact: this.#stored(
        "artifact",
        artifactRecords,
        (artifact) => artifact.createdAt
      ),
      run: this.#stored(
        "run",
        runRecords,
        (run) => run.record.timestamps.createdAt
      ),
      sandbox: this.#stored(
        "sandbox",
        sandboxRecords,
        (sandbox) => sandbox.createdAt
      ),
      session: this.#stored(
        "session",
        sessionRecords,
        (session) => session.updatedAt
      ),
      task: {
        get: async (id, depthOptions) => {
          const task = await asBusy(() =>
            getTask(
              database,
              taskId(id),
              depthOptions,
              scope === ALL_WORKSPACES ? undefined : scope.workspace
            )
          );
          return task === null ? undefined : shown("task", task.scope, task);
        },
        list: async (query) => {
          const page = await asBusy(() =>
            listTaskPage(
              database,
              query,
              scope === ALL_WORKSPACES ? undefined : scope.workspace
            )
          );
          return {
            ...page,
            items: page.items.map((task) => shown("task", task.scope, task)),
          };
        },
      },
      workspace: {
        get: workspace,
        list: async (query, limit) => {
          const records =
            scope === ALL_WORKSPACES
              ? ((await registry?.list()) ?? [])
              : [await registry?.read(scope.workspace)];
          const found = records.flatMap((record) =>
            record === undefined ? [] : [workspaceItem(record)]
          );
          return sliceRanked(found, limit ?? found.length, query.cursor ?? 0);
        },
      },
    };
  }

  async list<K extends ResourceKind>(
    kind: K,
    query: Queries[K] = {}
  ): Promise<Page<StoredResource<K>, number>> {
    const cursor = query.cursor ?? 0;
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      throw new RangeError("Page cursor must be a non-negative safe integer");
    }
    const limit = pageLimit(query.limit);
    return this.#readers[kind].list(query, limit);
  }

  all<K extends ResourceKind>(
    kind: K,
    query: Omit<Queries[K], "cursor" | "limit"> = {} as Omit<
      Queries[K],
      "cursor" | "limit"
    >
  ): Promise<readonly StoredResource<K>[]> {
    return collectPages((cursor) =>
      this.list(kind, {
        ...query,
        ...(cursor === undefined ? {} : { cursor }),
        limit: MAX_PAGE_LIMIT,
      } as Queries[K])
    );
  }

  get<K extends ResourceKind>(
    kind: K,
    id: string,
    options?: GetOptions[K]
  ): Promise<StoredResource<K> | undefined> {
    return this.#readers[kind].get(id, options);
  }

  count(kind: "artifact" | "session"): Promise<number> {
    return recordCount(
      this.#database,
      kind,
      this.scope === ALL_WORKSPACES ? undefined : this.scope.workspace
    );
  }

  async runs(limit?: number): Promise<readonly StoredResource<"run">[]> {
    const { items: runs } = await this.#readers.run.list({});
    if (limit === undefined) {
      return runs;
    }
    const taken = new Map<string, number>();
    return runs.filter(({ workspaceId }) => {
      const count = taken.get(workspaceId) ?? 0;
      taken.set(workspaceId, count + 1);
      return count < limit;
    });
  }

  async sessions(): Promise<readonly StoredResource<"session">[]> {
    return (await this.#readers.session.list({})).items;
  }

  async artifacts(): Promise<readonly StoredResource<"artifact">[]> {
    return (await this.#readers.artifact.list({})).items;
  }

  async sandboxes(): Promise<readonly StoredResource<"sandbox">[]> {
    return (await this.#readers.sandbox.list({})).items;
  }

  async messageTallies(
    sessions: readonly StoredResource<"session">[]
  ): Promise<ReadonlyMap<StoredResource<"session">, MessageTally>> {
    const tallies = new Map<StoredResource<"session">, MessageTally>();
    for (const [scope, group] of Map.groupBy(
      sessions,
      (row) => row.workspaceId
    )) {
      if (this.scope !== ALL_WORKSPACES && this.scope.workspace !== scope) {
        continue;
      }
      const store = new DatabaseSessionStore({
        database: this.#database,
        scope,
      });
      const batch = await store.messageTallies(group.map((row) => row.ref.id));
      for (const row of group) {
        const tally = batch.get(row.ref.id);
        if (tally) {
          tallies.set(row, tally);
        }
      }
    }
    return tallies;
  }

  async artifactFiles(
    contentId: Artifact["contentId"],
    workspaceId: string,
    options: { readonly blobs?: boolean } = {}
  ): Promise<readonly ArtifactFile[]> {
    if (
      contentId === null ||
      (this.scope !== ALL_WORKSPACES && workspaceId !== this.scope.workspace)
    ) {
      return [];
    }
    const store = new SqliteArtifactStore({
      database: this.#database,
      scope: workspaceId,
    });
    return asBusy(async () => {
      const content = await store.getContent(contentId);
      const files: ArtifactFile[] = [];
      for (const [path, node] of Object.entries(content?.tree ?? {})) {
        if (node.type !== "file") {
          continue;
        }
        files.push(
          options.blobs
            ? {
                blob:
                  node.blob === undefined
                    ? null
                    : ((await store.getBlob(node.blob))?.path ?? null),
                path,
              }
            : { path }
        );
      }
      return files;
    });
  }

  async #workspaces(
    kind: Exclude<AttributedKind, "task">
  ): Promise<readonly string[]> {
    return this.scope === ALL_WORKSPACES
      ? recordWorkspaces(this.#database, kind)
      : [this.scope.workspace];
  }

  async #get<K extends Exclude<AttributedKind, "task">>(
    kind: K,
    id: string,
    read: (scope: string) => Promise<readonly Values[K][]>
  ): Promise<StoredResource<K> | undefined> {
    const scopes =
      this.scope === ALL_WORKSPACES
        ? await recordWorkspaces(this.#database, kind, id)
        : [this.scope.workspace];
    if (scopes.length > 1) {
      throw new Error(
        `Duplicate ${kind} ID "${id}" in the Marbles database. Specify a workspace.`
      );
    }
    const [workspaceId] = scopes;
    if (workspaceId === undefined) {
      return;
    }
    const [value] = await asBusy(() => read(workspaceId));
    return value === undefined ? undefined : shown(kind, workspaceId, value);
  }

  #stored<K extends Exclude<ResourceKind, "task" | "workspace">>(
    kind: K,
    read: (
      database: StoreDatabase,
      owner: string,
      id: string | undefined,
      query: Queries[K]
    ) => Promise<readonly Values[K][]>,
    timestamp: (value: Values[K]) => number
  ): Reader<K> {
    return {
      get: (id) =>
        this.#get(kind, id, (owner) => read(this.#database, owner, id, {})),
      list: async (query, limit) => {
        const items: StoredResource<K>[] = [];
        for (const workspaceId of await this.#workspaces(kind)) {
          const rows = await asBusy(() =>
            read(this.#database, workspaceId, undefined, query)
          );
          for (const value of rows) {
            items.push(shown(kind, workspaceId, value));
          }
        }
        items.sort((a, b) => timestamp(b.value) - timestamp(a.value));
        return limit === undefined
          ? { items, total: items.length }
          : sliceRanked(items, limit, query.cursor ?? 0);
      },
    };
  }
}
