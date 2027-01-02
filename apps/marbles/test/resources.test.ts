import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Sessions } from "@foundry/agents/session";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { Artifacts } from "@foundry/artifacts";
import { Tasks } from "@foundry/tasks";
import { observe, tasks as tasksSource } from "@foundry.sh/marbles";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Catalog } from "~/authoring/catalog";
import { resourceLines } from "~/cli/format/resources";
import { createEngine } from "~/create";
import { asBusy } from "~/database/busy";
import {
  initializeDatabase,
  readResourceView,
  writeAsHost,
} from "~/database/open";
import { onResourceChange } from "~/database/resource-changes";
import { ALL_WORKSPACES, ResourceView } from "~/database/resources";
import { DatabaseSessionStore } from "~/database/sessions";
import { workspaceStores } from "~/database/stores";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { databasePath } from "~/paths";
import { readStatus } from "~/process/status";
import { workspaceStorage } from "~/storage/workspace";
import { WorkspaceRegistry } from "~/storage/workspaces";
import { seedWorkspace } from "./helpers/registry";
import { seedRuns } from "./helpers/stored-runs";
import { temporaryDirectory } from "./helpers/temporary";

const SEEN = "2026-11-01T00:00:00.000Z";

function changeTasks<T>(
  state: string,
  scope: string,
  work: (tasks: Tasks) => Promise<T>
): Promise<T> {
  return asBusy(() =>
    writeAsHost(state, async (database) => {
      const records = new DatabaseWorkspaceRecords({
        database,
        scope,
      });
      try {
        return await work(new Tasks({ store: records.taskStore }));
      } finally {
        await records.close();
      }
    })
  );
}

async function machine() {
  const state = temporaryDirectory("marbles-resources-");
  for (const id of ["ws1", "ws2"]) {
    await seedWorkspace(state, {
      config: null,
      firstSeen: SEEN,
      hosted: false,
      id,
      lastSeen: SEEN,
      root: `/repo/${id}`,
    });
  }
  const opened = await initializeDatabase(databasePath(state));
  const { database } = opened;
  const ws1 = workspaceStores(database, "ws1");
  const ws2 = workspaceStores(database, "ws2");
  await new Artifacts({ store: ws1.artifacts }).create({
    entries: { "notes.md": { bytes: "# Notes\n", mime: "text/markdown" } },
    name: "notes",
    type: "text/markdown",
  });
  await new Artifacts({ store: ws2.artifacts }).create({
    entries: { "plan.md": { bytes: "# Plan\n", mime: "text/markdown" } },
    name: "plan",
    type: "text/markdown",
  });
  await new Sessions({
    store: new DatabaseSessionStore({ database, scope: "ws1" }),
  }).createSession({ id: "s1" });
  await ws1.containers.commit({
    putContainers: [
      {
        createdAt: 1,
        id: "ct-1",
        nativeId: undefined,
        spec: "{}",
        status: "running",
        updatedAt: 1,
      },
    ],
  });
  opened.close();
  await seedRuns(state, "ws1", [
    { createdAt: 1, id: "rn-1", owner: null, status: "complete" },
  ]);
  return { state };
}

function names(state: string, workspace: string | typeof ALL_WORKSPACES) {
  return readResourceView(
    state,
    async (view) =>
      (await view.artifacts()).map((shown) => ({
        name: shown.value.name,
        owner: shown.workspaceId,
      })),
    workspace === ALL_WORKSPACES ? ALL_WORKSPACES : { workspace }
  );
}

describe("the resource views", () => {
  it("lists and gets all six durable kinds, including tasks created before the workspace was hosted", async () => {
    const { state } = await machine();
    const task = await changeTasks(state, "unregistered", (tasks) =>
      tasks.create({ tags: ["review"], title: "Review offline" })
    );
    const child = await changeTasks(state, "unregistered", (tasks) =>
      tasks.create({ parentId: task.id, title: "Check the draft" })
    );
    const next = await changeTasks(state, "ws1", (tasks) =>
      tasks.create({ tags: ["review"], title: "Second review" })
    );
    await readResourceView(state, async (view) => {
      for (const kind of [
        "artifact",
        "run",
        "sandbox",
        "session",
        "task",
        "workspace",
      ] as const) {
        const page = await view.list(kind, { limit: 1 });
        const [first] = page.items;
        expect(first?.ref.kind, kind).toBe(kind);
        if (!first) {
          throw new Error(`missing ${kind}`);
        }
        expect(await view.get(kind, first.ref.id), kind).toEqual(first);
        expect(await view.get(kind, "missing"), kind).toBeUndefined();
      }
      expect(
        await view.list("task", {
          depth: 1,
          limit: 1,
          tags: { all: ["review"] },
        })
      ).toMatchObject({
        items: [
          {
            ref: { id: task.id, kind: "task" },
            value: { subtasks: [{ id: child.id }], title: "Review offline" },
            workspaceId: "unregistered",
          },
        ],
        nextCursor: 1,
        total: 2,
      });
      expect(
        await view.list("task", {
          cursor: 1,
          limit: 1,
          tags: { all: ["review"] },
        })
      ).toMatchObject({
        items: [{ ref: { id: next.id }, workspaceId: "ws1" }],
        total: 2,
      });
      expect(
        (await view.list("task", { tags: { all: ["other"] } })).items
      ).toEqual([]);
      const workspaces = await view.list("workspace", { cursor: 1, limit: 1 });
      expect(workspaces).toMatchObject({
        items: [{ ref: { id: "ws2" }, workspaceId: null }],
        total: 2,
      });
      expect(workspaces.items[0]?.value).not.toHaveProperty("hosted");
    });
    await readResourceView(
      state,
      async (view) => {
        expect(await view.get("task", task.id)).toBeUndefined();
        expect(await view.get("workspace", "ws2")).toBeUndefined();
        expect(
          (await view.list("workspace")).items.map(({ ref }) => ref.id)
        ).toEqual(["ws1"]);
      },
      { workspace: "ws1" }
    );
  });

  it("resolves the same ID independently for two resource kinds", async () => {
    const { state } = await machine();
    const opened = await initializeDatabase(databasePath(state));
    try {
      const { database } = opened;
      await new Sessions({
        store: new DatabaseSessionStore({ database, scope: "ws2" }),
      }).createSession({ id: "rn-1" });
      const view = new ResourceView({ database });
      expect(await view.get("session", "rn-1")).toMatchObject({
        ref: { id: "rn-1", kind: "session" },
        workspaceId: "ws2",
      });
      expect(await view.get("run", "rn-1")).toMatchObject({
        ref: { id: "rn-1", kind: "run" },
        workspaceId: "ws1",
      });
    } finally {
      opened.close();
    }
  });

  it("show what a workspace owns, and everything once across every workspace", async () => {
    const { state } = await machine();
    expect(await names(state, "ws1")).toEqual([
      { name: "notes", owner: "ws1" },
    ]);
    expect(await names(state, "ws2")).toEqual([{ name: "plan", owner: "ws2" }]);
    expect(
      (await names(state, ALL_WORKSPACES))?.map((shown) => shown.name).sort()
    ).toEqual(["notes", "plan"]);
    const kinds = await readResourceView(
      state,
      async (view) => ({
        runs: (await view.runs()).map((shown) => shown.value.record.id),
        sandboxes: (await view.sandboxes()).map((shown) => shown.ref.id),
        sessions: (await view.sessions()).map((shown) => shown.ref.id),
      }),
      { workspace: "ws1" }
    );
    expect(kinds).toEqual({
      runs: ["rn-1"],
      sandboxes: ["ct-1"],
      sessions: ["s1"],
    });
    expect(
      await readResourceView(
        state,
        async (view) => [
          ...(await view.runs()),
          ...(await view.sessions()),
          ...(await view.sandboxes()),
        ],
        { workspace: "ws2" }
      )
    ).toEqual([]);
  });

  it("read SQLite attribution independently of the workspace directory", async () => {
    const { state } = await machine();
    const elsewhere = temporaryDirectory("marbles-resources-elsewhere-");
    rmSync(join(state, "ws1"), { force: true, recursive: true });
    symlinkSync(elsewhere, join(state, "ws1"));
    const scopes = ["ws1", "../outside", "z".repeat(2048), "ws2"];
    for (const scope of scopes) {
      await changeTasks(state, scope, (tasks) =>
        tasks.create({ title: scope })
      );
    }
    const visible = await readResourceView(state, (view) => view.list("task"));
    expect(visible?.items.map(({ workspaceId }) => workspaceId).sort()).toEqual(
      scopes.toSorted()
    );
    expect(await names(state, "ws1")).toEqual([
      { name: "notes", owner: "ws1" },
    ]);
    expect(
      (await names(state, ALL_WORKSPACES))?.map(({ name }) => name).sort()
    ).toEqual(["notes", "plan"]);
  });

  it("read sessions and their tallies in a batch per owner", async () => {
    const { state } = await machine();
    const opened = await initializeDatabase(databasePath(state));
    try {
      const { database } = opened;
      const sessions = new Sessions({
        store: new DatabaseSessionStore({ database, scope: "ws1" }),
      });
      for (let index = 0; index < 30; index += 1) {
        await sessions.createSession({ id: `many-${String(index)}` });
      }
      const getSession = vi.spyOn(SqliteSessionStore.prototype, "getSession");
      const getSessions = vi.spyOn(SqliteSessionStore.prototype, "getSessions");
      const listMessages = vi.spyOn(
        SqliteSessionStore.prototype,
        "listMessages"
      );
      const tallies = vi.spyOn(SqliteSessionStore.prototype, "messageTallies");
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      const view = new ResourceView({
        database,
        scope: { workspace: "ws1" },
      });
      const lines = await resourceLines("session", view, "ws1");
      expect(lines).toHaveLength(31);
      expect(getSession).not.toHaveBeenCalled();
      expect(listMessages).not.toHaveBeenCalled();
      expect(getSessions).toHaveBeenCalledTimes(1);
      expect(tallies).toHaveBeenCalledTimes(1);
    } finally {
      opened.close();
    }
  });

  it("read nothing, and make no database, under an empty state root", async () => {
    const state = temporaryDirectory("marbles-resources-");
    expect(
      await readResourceView(state, (view) => view.runs())
    ).toBeUndefined();
    expect(existsSync(join(state, "marbles.db"))).toBe(false);
  });

  it("reads the final state after offline edits without replaying callbacks to a new observer", async () => {
    const state = temporaryDirectory("marbles-catchup-task-");
    const root = temporaryDirectory("marbles-catchup-repo-");
    const workspace = workspaceStorage(state, root);
    await seedWorkspace(state, {
      config: null,
      firstSeen: SEEN,
      hosted: false,
      id: workspace.id,
      lastSeen: SEEN,
      root: workspace.root,
    });
    const created = await changeTasks(state, workspace.id, (tasks) =>
      tasks.create({ tags: ["review"], title: "Review" })
    );
    const edited1 = await changeTasks(state, workspace.id, (tasks) =>
      tasks.update(created.id, {
        expectedRevision: created.revision,
        title: "Review v2",
      })
    );
    const edited2 = await changeTasks(state, workspace.id, (tasks) =>
      tasks.update(created.id, {
        expectedRevision: edited1.revision,
        title: "Review v3",
      })
    );
    await changeTasks(state, workspace.id, (tasks) =>
      tasks.delete(created.id, { expectedRevision: edited2.revision })
    );

    expect(
      await readResourceView(state, (view) => view.get("task", created.id))
    ).toBeUndefined();

    const seen: string[] = [];
    const catalog = Catalog.collect([
      observe(
        tasksSource,
        (event) => {
          seen.push(event.type);
        },
        { name: "after-restart" }
      ),
    ]);
    const engine = createEngine({
      catalog,
      dataDir: state,
      print: () => undefined,
      providers: [],
      root: workspace.root,
      workspaceId: workspace.id,
    });
    try {
      await engine.start();
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      expect(seen, "no historical callbacks on registration").toEqual([]);
      await changeTasks(state, workspace.id, (tasks) =>
        tasks.create({ title: "After registration" })
      );
      await vi.waitFor(() => expect(seen).toEqual(["tasks.changed"]), {
        timeout: 5000,
      });
    } finally {
      await engine.dispose();
    }
  });

  it("isolates identical session IDs and concurrent writes by scope and supports cross-kind ID reuse", async () => {
    const state = temporaryDirectory("marbles-identity-");
    const opened = await initializeDatabase(databasePath(state));
    try {
      const { database } = opened;
      const ws1Sessions = new Sessions({
        store: new DatabaseSessionStore({ database, scope: "ws1" }),
      });
      const ws2Sessions = new Sessions({
        store: new DatabaseSessionStore({ database, scope: "ws2" }),
      });
      const first = await ws1Sessions.createSession({
        id: "shared-id",
        title: "Review",
      });
      const second = await ws1Sessions.createSession({ title: "Review" });
      expect(first.id).not.toBe(second.id);
      expect(second.title).toBe("Review");

      await expect(
        ws1Sessions.createSession({ id: "shared-id", title: "Overwrite same" })
      ).resolves.toMatchObject({ id: "shared-id", title: "Review" });
      await expect(
        ws2Sessions.createSession({ id: "shared-id", title: "Overwrite other" })
      ).resolves.toMatchObject({ title: "Overwrite other" });

      const concurrent = await Promise.allSettled([
        ws1Sessions.createSession({ id: "race-id", title: "From ws1" }),
        ws2Sessions.createSession({ id: "race-id", title: "From ws2" }),
      ]);
      expect(concurrent.map((result) => result.status)).toEqual([
        "fulfilled",
        "fulfilled",
      ]);

      const task = await changeTasks(state, "ws2", (tasks) =>
        tasks.create({ id: "shared-id", title: "Task with same ID" })
      );
      expect(task.id).toBe("shared-id");

      const view = new ResourceView({ database, scope: { workspace: "ws1" } });
      const other = new ResourceView({ database, scope: { workspace: "ws2" } });
      await expect(
        new ResourceView({ database }).get("session", "shared-id")
      ).rejects.toThrow("Duplicate");
      expect(await other.get("session", "shared-id")).toMatchObject({
        value: { title: "Overwrite other" },
        workspaceId: "ws2",
      });
      expect(await view.get("session", "shared-id")).toMatchObject({
        ref: { id: "shared-id", kind: "session" },
        value: { title: "Review" },
        workspaceId: "ws1",
      });
      expect(await other.get("task", "shared-id")).toMatchObject({
        ref: { id: "shared-id", kind: "task" },
        value: { title: "Task with same ID" },
        workspaceId: "ws2",
      });
    } finally {
      opened.close();
    }
  });

  it("paginates all workspaces past the 50-item default page limit in status and target resolution", async () => {
    const state = temporaryDirectory("marbles-many-workspaces-");
    const roots: { readonly id: string; readonly root: string }[] = [];
    for (let index = 0; index < 55; index += 1) {
      const id = `ws-${String(index).padStart(3, "0")}`;
      const root = `/repo/${id}`;
      roots.push({ id, root });
      await seedWorkspace(state, {
        config: null,
        firstSeen: SEEN,
        hosted: false,
        id,
        lastSeen: SEEN,
        root,
      });
    }
    const status = await readStatus(state);
    expect(status.workspaces).toHaveLength(55);
    const last = roots.at(-1);
    if (!last) {
      throw new Error("missing last workspace");
    }
    (await initializeDatabase(databasePath(state))).close();
    const listed = await readResourceView(state, (v) => v.all("workspace"));
    expect(listed).toHaveLength(55);
    expect(listed?.find(({ ref }) => ref.id === last.id)?.value).toMatchObject(
      last
    );
    expect(
      listed?.find(({ value }) => value.root === last.root)?.value
    ).toMatchObject(last);
  });

  it("defers resource-change notifications until commit and suppresses them on rollback or savepoint rollback", async () => {
    const state = temporaryDirectory("marbles-commit-effects-");
    const opened = await initializeDatabase(databasePath(state));
    const events: string[] = [];
    const seenInsideListener: number[] = [];
    const unsubscribe = onResourceChange((workspaceId) => {
      events.push(workspaceId);
      seenInsideListener.push(events.length);
    });
    try {
      const { database } = opened;

      const write = async (db: typeof database, scope: string) => {
        await new Sessions({
          store: new DatabaseSessionStore({ database: db, scope }),
        }).createSession({ id: "shared" });
      };
      await expect(
        database.transaction(async (tx) => {
          await write(tx, "rolled-back");
          expect(events).toEqual([]);
          throw new Error("abort");
        })
      ).rejects.toThrow("abort");
      await database.transaction(async (tx) => {
        await write(tx, "outer");
        await expect(
          tx.transaction(async (child) => {
            await write(child, "inner");
            throw new Error("savepoint");
          })
        ).rejects.toThrow("savepoint");
        expect(events).toEqual([]);
      });
      expect(events).toEqual(["outer"]);
      expect(seenInsideListener).toEqual([1]);
      const registry = new WorkspaceRegistry({ directory: state });
      const proj = join(state, "proj");
      mkdirSync(proj, { recursive: true });
      const ws = workspaceStorage(state, proj);
      let readVisible = false;
      const checkRead = onResourceChange((workspaceId) => {
        if (workspaceId === ws.id) {
          registry
            .read(ws.id)
            .then((row) => {
              readVisible = row?.id === ws.id;
            })
            .catch(() => undefined);
        }
      });
      try {
        await registry.touch(ws, null, { hosted: true });
        await vi.waitFor(() => expect(readVisible).toBe(true), {
          timeout: 2000,
        });
      } finally {
        checkRead();
      }
    } finally {
      unsubscribe();
      opened.close();
    }
  });
});
