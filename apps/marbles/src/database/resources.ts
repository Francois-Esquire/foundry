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
  latestChangeSequence,
  type ResourceChangesPage,
  type ResourceChangesQuery,
  readResourceChanges,
} from "~/database/resource-changes";
import {
  artifactRecords,
  recordAttributions,
  recordCount,
  recordWorkspaces,
  sandboxRecords,
  sessionRecords,
} from "~/database/resource-records";
import { type RunResource, runRecords } from "~/database/resource-runs";
import { DatabaseSessionStore } from "~/database/sessions";
import type { StoreDatabase } from "~/database/types";
import { WorkspaceRegistry } from "~/database/workspaces";
import type { ResourceKind, ResourceRef } from "~/lib/definitions/resources";
import type { RunFilter } from "~/lib/runs/resource";
import type { WorkspaceRecord } from "~/state/workspace";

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
  readonly blob: string | null;
  readonly path: string;
}

export interface ResourceViewOptions {
  readonly database: StoreDatabase;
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
    const registry = new WorkspaceRegistry({ database });
    const workspace = async (id: string) => {
      const value = await registry.read(id);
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
            getTask(database, taskId(id), depthOptions)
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
              ? await registry.list()
              : [await registry.read(scope.workspace)];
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

  changesSince(query: ResourceChangesQuery = {}): Promise<ResourceChangesPage> {
    return asBusy(() =>
      readResourceChanges(
        this.#database,
        query,
        this.scope === ALL_WORKSPACES ? undefined : this.scope.workspace
      )
    );
  }

  latestChangeSequence(): Promise<number> {
    return asBusy(() => latestChangeSequence(this.#database));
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
    ids: readonly string[]
  ): Promise<ReadonlyMap<string, MessageTally>> {
    const tallies = new Map<string, MessageTally>();
    const attributions = await recordAttributions(
      this.#database,
      "session",
      ids
    );
    for (const [scope, sessions] of Map.groupBy(
      attributions,
      ([, workspace]) => workspace
    )) {
      const store = new DatabaseSessionStore({
        database: this.#database,
        scope,
      });
      for (const [id, tally] of await store.messageTallies(
        sessions.map(([sessionId]) => sessionId)
      )) {
        tallies.set(id, tally);
      }
    }
    return tallies;
  }

  async artifactFiles(
    id: string,
    workspaceId?: string
  ): Promise<readonly ArtifactFile[]> {
    const owner =
      workspaceId ??
      (await recordAttributions(this.#database, "artifact", [id])).get(id);
    if (owner === undefined) {
      return [];
    }
    const store = new SqliteArtifactStore({
      database: this.#database,
      scope: owner,
    });
    return asBusy(async () => {
      const [artifact] = await artifactRecords(this.#database, owner, id);
      if (artifact === undefined || artifact.contentId === null) {
        return [];
      }
      const content = await store.getContent(artifact.contentId);
      const files: ArtifactFile[] = [];
      for (const [path, node] of Object.entries(content?.tree ?? {})) {
        if (node.type === "file") {
          const blob = await store.getBlob(node.blobId);
          files.push({ blob: blob?.path ?? null, path });
        }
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
    const workspaceId = (
      await recordAttributions(this.#database, kind, [id])
    ).get(id);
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
