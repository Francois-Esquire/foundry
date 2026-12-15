import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Sessions } from "@foundry/agents/session";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { Artifacts } from "@foundry/artifacts";
import type { RunId } from "@foundry/queue";
import { Tasks } from "@foundry/tasks";
import { observe, tasks as tasksSource } from "@foundry.sh/marbles";
import { Effect } from "effect";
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
import {
  DuplicateResourceIdError,
  onResourceChange,
  recordResourceChanges,
} from "~/database/resource-changes";
import { ALL_WORKSPACES, ResourceView } from "~/database/resources";
import { DatabaseRunStore } from "~/database/runs";
import { DatabaseSessionStore } from "~/database/sessions";
import { workspaceStores } from "~/database/stores";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { WorkspaceRegistry } from "~/database/workspaces";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { stateDatabase } from "~/layout";
import { readStatus } from "~/process/status";
import { workspaceState } from "~/state/workspace";
import { putRun } from "./helpers/queue-runs";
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
        liveness: NODE_OWNER_LIVENESS,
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
  const opened = await initializeDatabase(stateDatabase(state));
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
        expect((await view.get("task", task.id))?.ref).toEqual({
          id: task.id,
          kind: "task",
        });
        expect((await view.get("workspace", "ws2"))?.ref).toEqual({
          id: "ws2",
          kind: "workspace",
        });
        expect(
          (await view.list("workspace")).items.map(({ ref }) => ref.id)
        ).toEqual(["ws1"]);
      },
      { workspace: "ws1" }
    );
  });

  it("keeps the original session and its attribution when another workspace tries to reuse its ID", async () => {
    const { state } = await machine();
    const opened = await initializeDatabase(stateDatabase(state));
    try {
      const second = new Sessions({
        store: new DatabaseSessionStore({
          database: opened.database,
          scope: "ws2",
        }),
      });
      await expect(second.createSession({ id: "s1" })).rejects.toThrow(
        DuplicateResourceIdError
      );
      const global = new ResourceView({ database: opened.database });
      const session = await global.get("session", "s1");
      expect(session?.ref).toEqual({ id: "s1", kind: "session" });
      expect(session?.workspaceId).toBe("ws1");
    } finally {
      opened.close();
    }
  });

  it("resolves the same ID independently for two resource kinds", async () => {
    const { state } = await machine();
    const opened = await initializeDatabase(stateDatabase(state));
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
    const opened = await initializeDatabase(stateDatabase(state));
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

  it("catches up offline task create, repeated edits, and deletion without replaying callbacks to a new observer", async () => {
    const state = temporaryDirectory("marbles-catchup-task-");
    const root = temporaryDirectory("marbles-catchup-repo-");
    const workspace = workspaceState(state, root);
    await seedWorkspace(state, {
      config: null,
      firstSeen: SEEN,
      hosted: false,
      id: workspace.id,
      lastSeen: SEEN,
      root: workspace.root,
    });
    const checkpoint =
      (await readResourceView(state, (view) => view.latestChangeSequence())) ??
      0;

    // Daemon stopped, no observer registered: create, edit twice, delete.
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

    // After restart, a reader with the earlier checkpoint sees one coalesced tombstone with attribution.
    const page = await readResourceView(state, (view) =>
      view.changesSince({ after: checkpoint })
    );
    expect(page?.items).toEqual([
      {
        ref: { id: created.id, kind: "task" },
        removed: true,
        sequence: expect.any(Number),
        workspaceId: workspace.id,
      },
    ]);
    expect(
      await readResourceView(state, (view) => view.get("task", created.id))
    ).toBeUndefined();

    // A newly registered observer picks up from now without replaying old offline work.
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
      print: () => undefined,
      providers: [],
      root: workspace.root,
      stateDir: state,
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

  it("allows duplicate display names, rejects duplicate explicit session IDs, and allows cross-kind ID reuse", async () => {
    const state = temporaryDirectory("marbles-identity-");
    const opened = await initializeDatabase(stateDatabase(state));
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

      // Duplicate explicit session ID in another workspace fails without overwriting; same-workspace createSession is idempotent and preserves original.
      await expect(
        ws1Sessions.createSession({ id: "shared-id", title: "Overwrite same" })
      ).resolves.toMatchObject({ id: "shared-id", title: "Review" });
      await expect(
        ws2Sessions.createSession({ id: "shared-id", title: "Overwrite other" })
      ).rejects.toThrow(DuplicateResourceIdError);

      // Concurrent cross-workspace creation of the same explicit ID: exactly one wins.
      const concurrent = await Promise.allSettled([
        ws1Sessions.createSession({ id: "race-id", title: "From ws1" }),
        ws2Sessions.createSession({ id: "race-id", title: "From ws2" }),
      ]);
      expect(
        concurrent.filter((result) => result.status === "fulfilled")
      ).toHaveLength(1);
      expect(
        concurrent.filter((result) => result.status === "rejected")
      ).toHaveLength(1);

      // A task may reuse the same raw ID as a session.
      const task = await changeTasks(state, "ws2", (tasks) =>
        tasks.create({ id: "shared-id", title: "Task with same ID" })
      );
      expect(task.id).toBe("shared-id");

      const view = new ResourceView({ database });
      expect(await view.get("session", "shared-id")).toMatchObject({
        ref: { id: "shared-id", kind: "session" },
        value: { title: "Review" },
        workspaceId: "ws1",
      });
      expect(await view.get("task", "shared-id")).toMatchObject({
        ref: { id: "shared-id", kind: "task" },
        value: { title: "Task with same ID" },
        workspaceId: "ws2",
      });
    } finally {
      opened.close();
    }
  });

  it("tracks catch-up through real writers for all six kinds, skips rollbacks, and handles writes between paginated reads", async () => {
    const state = temporaryDirectory("marbles-catchup-all-");
    const root1 = temporaryDirectory("marbles-catchup-ws1-");
    const root2 = temporaryDirectory("marbles-catchup-ws2-");
    const ws1 = workspaceState(state, root1);
    const ws2 = workspaceState(state, root2);
    const opened = await initializeDatabase(stateDatabase(state));
    try {
      const { database } = opened;
      const registry = new WorkspaceRegistry({ database });
      const view = new ResourceView({ database });

      // 1. Workspace: initial touch records a marker; routine lastSeen-only touch does not.
      await registry.touch(ws1, null, { hosted: true });
      const afterWs1 = await view.latestChangeSequence();
      expect(afterWs1).toBeGreaterThan(0);
      await registry.touch(ws1, null);
      expect(
        await view.latestChangeSequence(),
        "routine touch does not advance sequence"
      ).toBe(afterWs1);
      await registry.unhost(ws1.id);
      const afterUnhost = await view.latestChangeSequence();
      expect(afterUnhost).toBeGreaterThan(afterWs1);

      // 2. Task: create, cross-workspace edit preserving attribution, and failed revision rollback.
      const task = await changeTasks(state, ws1.id, (tasks) =>
        tasks.create({ tags: ["ship"], title: "Ship it" })
      );
      await changeTasks(state, ws2.id, (tasks) =>
        tasks.update(task.id, {
          expectedRevision: task.revision,
          title: "Shipped from ws2",
        })
      );
      const beforeTaskRollback = await view.latestChangeSequence();
      await expect(
        changeTasks(state, ws1.id, (tasks) =>
          tasks.update(task.id, {
            expectedRevision: 999,
            title: "Stale write",
          })
        )
      ).rejects.toThrow();
      expect(
        await view.latestChangeSequence(),
        "failed task write produces no marker"
      ).toBe(beforeTaskRollback);
      expect(
        await view.get("task", task.id),
        "failed task write leaves stored task unchanged"
      ).toMatchObject({
        value: { revision: task.revision + 1, title: "Shipped from ws2" },
        workspaceId: ws1.id,
      });

      // 3. Session: create and failed revision rollback.
      const sessionStore = new DatabaseSessionStore({
        database,
        scope: ws1.id,
      });
      const sessions = new Sessions({ store: sessionStore });
      const session = await sessions.createSession({
        id: "sess-1",
        title: "Agent",
      });
      const beforeSessionRollback = await view.latestChangeSequence();
      await expect(
        sessionStore.commit({
          expectedRevision: { [session.id]: 999 },
          putSessions: [{ ...session, title: "Stale" }],
        })
      ).rejects.toThrow();
      expect(
        await view.latestChangeSequence(),
        "failed session write produces no marker"
      ).toBe(beforeSessionRollback);

      // Message-only write for an existing session emits a fresh, non-removed marker.
      await sessionStore.commit({
        putMessages: [
          {
            createdAt: 1,
            id: "msg-existing",
            parts: [{ text: "hello", type: "text" }],
            role: "user",
            sessionId: session.id,
            status: "complete",
            updatedAt: 1,
          },
        ],
      });
      const afterExistingMsg = await view.changesSince({
        after: beforeSessionRollback,
      });
      expect(
        afterExistingMsg.items,
        "message-only write for existing session emits a fresh marker"
      ).toEqual([
        {
          ref: { id: session.id, kind: "session" },
          removed: false,
          sequence: expect.any(Number),
          workspaceId: ws1.id,
        },
      ]);

      // Message written before any session row exists neither emits a marker nor reserves the ID.
      const beforeOrphanMsg = await view.latestChangeSequence();
      await sessionStore.commit({
        putMessages: [
          {
            createdAt: 1,
            id: "msg-orphan",
            parts: [{ text: "hello", type: "text" }],
            role: "user",
            sessionId: "orphan-session",
            status: "complete",
            updatedAt: 1,
          },
        ],
      });
      expect(
        await view.latestChangeSequence(),
        "message for nonexistent session does not advance sequence"
      ).toBe(beforeOrphanMsg);
      const ws2Session = await new Sessions({
        store: new DatabaseSessionStore({ database, scope: ws2.id }),
      }).createSession({ id: "orphan-session", title: "Real session" });
      expect(ws2Session.id).toBe("orphan-session");

      // 4. Artifact: create and delete.
      const stores = workspaceStores(database, ws1.id);
      const artifacts = new Artifacts({ store: stores.artifacts });
      const artifact = await artifacts.create({
        entries: { "a.txt": { bytes: "hello", mime: "text/plain" } },
        name: "draft",
        type: "text/plain",
      });

      // 5. Sandbox: put and delete.
      await stores.containers.commit({
        putContainers: [
          {
            createdAt: 1,
            id: "sb-1",
            nativeId: undefined,
            spec: "{}",
            status: "running",
            updatedAt: 1,
          },
        ],
      });

      // 6. Run: commit via DatabaseRunStore and delete.
      const runStore = new DatabaseRunStore({ database, scope: ws1.id });
      const queue = await runStore.open(() => undefined);
      await putRun(queue, "rn-catchup", "complete", { output: "ok" });

      // Verify all six kinds appear in catch-up with correct attribution.
      const allChanges = await view.changesSince({ after: 0 });
      expect(allChanges.items.map((item) => item.ref.kind)).toEqual([
        "workspace",
        "task",
        "session",
        "session",
        "artifact",
        "sandbox",
        "run",
      ]);
      expect(
        allChanges.items.find((item) => item.ref.kind === "task")?.workspaceId,
        "cross-workspace task edit preserves original workspace attribution"
      ).toBe(ws1.id);
      expect(
        allChanges.items.find((item) => item.ref.kind === "workspace")
          ?.workspaceId
      ).toBeNull();

      // Paginated catch-up with a write occurring between page 1 and page 2.
      const page1 = await view.changesSince({ after: 0, limit: 2 });
      expect(page1.hasMore).toBe(true);
      expect(page1.items).toHaveLength(2);
      // Mutate an already-present resource (session) AND delete sandbox between pages.
      await stores.containers.commit({ deleteContainers: ["sb-1"] });
      await Effect.runPromise(
        queue.commit({ deleteRuns: ["rn-catchup" as RunId] })
      );
      await artifacts.delete(artifact.id);

      const page2 = await view.changesSince({
        after: page1.cursor,
        limit: 10,
        through: page1.through,
      });
      expect(page2.hasMore).toBe(false);
      expect(page2.cursor).toBe(page1.through);
      expect(page2.items).toEqual([
        {
          ref: { id: session.id, kind: "session" },
          removed: false,
          sequence: allChanges.items.find((item) => item.ref.id === session.id)
            ?.sequence,
          workspaceId: ws1.id,
        },
        {
          ref: { id: "orphan-session", kind: "session" },
          removed: false,
          sequence: allChanges.items.find(
            (item) => item.ref.id === "orphan-session"
          )?.sequence,
          workspaceId: ws2.id,
        },
      ]);

      // Next catch-up interval sees the writes that happened between page 1 and page 2.
      const nextInterval = await view.changesSince({ after: page2.cursor });
      expect(nextInterval.items).toEqual([
        {
          ref: { id: "sb-1", kind: "sandbox" },
          removed: true,
          sequence: expect.any(Number),
          workspaceId: ws1.id,
        },
        {
          ref: { id: "rn-catchup", kind: "run" },
          removed: true,
          sequence: expect.any(Number),
          workspaceId: ws1.id,
        },
        {
          ref: { id: artifact.id, kind: "artifact" },
          removed: true,
          sequence: expect.any(Number),
          workspaceId: ws1.id,
        },
      ]);

      // ResourceView task reads (list/get with tags & depth) and readStatus.
      const child = await changeTasks(state, ws1.id, (tasks) =>
        tasks.create({ parentId: task.id, title: "Subtask" })
      );
      const listedTasks = await readResourceView(
        state,
        (v) => v.list("task", { depth: 1, tags: { all: ["ship"] } }),
        { workspace: ws1.id }
      );
      expect(listedTasks?.items.map(({ value }) => value)).toMatchObject([
        { id: task.id, subtasks: [{ id: child.id }] },
      ]);
      const fetchedTask = await readResourceView(
        state,
        (v) => v.get("task", task.id, { depth: 1 }),
        { workspace: ws1.id }
      );
      expect(fetchedTask?.value).toMatchObject({
        id: task.id,
        subtasks: [{ id: child.id }],
      });
      const status = await readStatus(state);
      expect(status.workspaces).toMatchObject([
        { hosted: false, id: ws1.id, root: ws1.root },
      ]);

      // Same-commit delete + put emits a live marker (removed: false), not a tombstone.
      const beforeReplace = await view.latestChangeSequence();
      await stores.containers.commit({
        deleteContainers: ["sb-replace"],
        putContainers: [
          {
            createdAt: 2,
            id: "sb-replace",
            nativeId: undefined,
            spec: "{}",
            status: "running",
            updatedAt: 2,
          },
        ],
      });
      const replaced = await view.changesSince({ after: beforeReplace });
      expect(replaced.items).toEqual([
        {
          ref: { id: "sb-replace", kind: "sandbox" },
          removed: false,
          sequence: expect.any(Number),
          workspaceId: ws1.id,
        },
      ]);

      // Future `through` is clamped to the committed head so later writes are not skipped.
      const head = await view.latestChangeSequence();
      const clamped = await view.changesSince({
        after: head,
        through: head + 100,
      });
      expect(clamped).toEqual({
        cursor: head,
        hasMore: false,
        items: [],
        through: head,
      });
      const afterClamped = await changeTasks(state, ws1.id, (tasks) =>
        tasks.create({ id: "tombstone-id", title: "Will delete" })
      );
      expect(
        (await view.changesSince({ after: clamped.cursor })).items
      ).toMatchObject([
        { ref: { id: afterClamped.id, kind: "task" }, removed: false },
      ]);

      // Deleting in ws1 preserves ws1's tombstone and rejects recreating the same ID in ws2.
      await changeTasks(state, ws1.id, (tasks) =>
        tasks.delete(afterClamped.id, {
          expectedRevision: afterClamped.revision,
        })
      );
      await expect(
        changeTasks(state, ws2.id, (tasks) =>
          tasks.create({ id: "tombstone-id", title: "Reuse in ws2" })
        )
      ).rejects.toThrow(DuplicateResourceIdError);
      const ws1View = new ResourceView({
        database,
        scope: { workspace: ws1.id },
      });
      expect(
        (await ws1View.changesSince({ after: clamped.cursor })).items
      ).toMatchObject([
        {
          ref: { id: "tombstone-id", kind: "task" },
          removed: true,
          workspaceId: ws1.id,
        },
      ]);

      await runStore.close();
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
    const listed = await readResourceView(state, (v) => v.all("workspace"));
    expect(listed).toHaveLength(55);
    expect(listed?.find(({ ref }) => ref.id === last.id)?.value).toMatchObject(
      last
    );
    expect(
      listed?.find(({ value }) => value.root === last.root)?.value
    ).toMatchObject(last);
  });

  it("moves legacy per-workspace run transcripts safely, preserves both originals on collision, and can be rerun", () => {
    const script = resolve("one-time/move-run-output.ts");
    const state = temporaryDirectory("marbles-move-output-");
    const wsA = "aaaaaaaaaaaa";
    const wsB = "bbbbbbbbbbbb";
    mkdirSync(join(state, wsA, "output"), { recursive: true });
    mkdirSync(join(state, wsB, "output"), { recursive: true });
    const aDup = join(state, wsA, "output", "dup.jsonl");
    const bDup = join(state, wsB, "output", "dup.jsonl");
    const aUnique = join(state, wsA, "output", "run-1.jsonl");
    writeFileSync(aDup, "from-a\n");
    writeFileSync(bDup, "from-b\n");
    writeFileSync(aUnique, "unique\n");

    // Collision fails and preserves all originals untouched.
    const collided = spawnSync("bun", [script, state], { encoding: "utf8" });
    expect(collided.status).not.toBe(0);
    expect(readFileSync(aDup, "utf8")).toBe("from-a\n");
    expect(readFileSync(bDup, "utf8")).toBe("from-b\n");
    expect(readFileSync(aUnique, "utf8")).toBe("unique\n");
    expect(existsSync(join(state, "output", "dup.jsonl"))).toBe(false);

    // Resolve collision, run succeeds and moves transcripts to <state>/output/<runId>.jsonl.
    rmSync(bDup);
    const moved = spawnSync("bun", [script, state], { encoding: "utf8" });
    expect(moved.status, moved.stderr).toBe(0);
    expect(readFileSync(join(state, "output", "dup.jsonl"), "utf8")).toBe(
      "from-a\n"
    );
    expect(readFileSync(join(state, "output", "run-1.jsonl"), "utf8")).toBe(
      "unique\n"
    );
    expect(existsSync(join(state, wsA))).toBe(false);

    // Rerunning after success is a clean no-op.
    const rerun = spawnSync("bun", [script, state], { encoding: "utf8" });
    expect(rerun.status, rerun.stderr).toBe(0);
    expect(rerun.stdout).toContain("Moved 0 run transcript(s)");
  });

  it("defers resource-change notifications until commit and suppresses them on rollback or savepoint rollback", async () => {
    const state = temporaryDirectory("marbles-commit-effects-");
    const opened = await initializeDatabase(stateDatabase(state));
    const events: string[] = [];
    const seenInsideListener: number[] = [];
    const unsubscribe = onResourceChange((workspaceId) => {
      events.push(workspaceId);
      seenInsideListener.push(events.length);
    });
    try {
      const { database } = opened;

      await expect(
        database.transaction(async (tx) => {
          await recordResourceChanges(tx, [
            { id: "task-rollback", kind: "task", workspaceId: "ws-rollback" },
          ]);
          expect(events, "pre-commit inside tx").toEqual([]);
          throw new Error("rollback now");
        })
      ).rejects.toThrow("rollback now");
      expect(events, "after rollback").toEqual([]);

      await database.transaction(async (tx) => {
        await recordResourceChanges(tx, [
          { id: "task-outer", kind: "task", workspaceId: "ws-outer" },
        ]);
        await expect(
          tx.transaction(async (nested) => {
            await recordResourceChanges(nested, [
              { id: "task-inner", kind: "task", workspaceId: "ws-inner" },
            ]);
            expect(events, "pre-commit inside savepoint").toEqual([]);
            throw new Error("savepoint abort");
          })
        ).rejects.toThrow("savepoint abort");
        expect(events, "still pre-commit before outer commit").toEqual([]);
      });
      expect(events, "after outer commit").toEqual(["ws-outer"]);
      expect(seenInsideListener).toEqual([1]);

      const outerTxProj = join(state, "outer-tx-proj");
      mkdirSync(outerTxProj, { recursive: true });
      const outerTxWs = workspaceState(state, outerTxProj);
      await expect(
        database.transaction(async (tx) => {
          await new WorkspaceRegistry({ database: tx }).touch(outerTxWs, null, {
            hosted: true,
          });
          expect(
            events,
            "nested store on outer tx does not flush on savepoint release"
          ).toEqual(["ws-outer"]);
          throw new Error("outer tx rollback");
        })
      ).rejects.toThrow("outer tx rollback");
      expect(
        events,
        "outer tx rollback suppresses nested store notification"
      ).toEqual(["ws-outer"]);

      const { runAfterCommit } = await import("@foundry/core/storage");
      const deferred: (() => Promise<void>)[] = [];
      await database.transaction(async (tx) => {
        await recordResourceChanges(
          tx,
          [{ id: "task-explicit", kind: "task", workspaceId: "ws-explicit" }],
          { afterCommit: (op) => deferred.push(op) }
        );
      });
      expect(events, "still buffered in explicit CommitEffects").toEqual([
        "ws-outer",
      ]);
      await runAfterCommit(deferred);
      expect(events, "flushed via runAfterCommit").toEqual([
        "ws-outer",
        "ws-explicit",
      ]);

      const registry = new WorkspaceRegistry({ database });
      const proj = join(state, "proj");
      mkdirSync(proj, { recursive: true });
      const ws = workspaceState(state, proj);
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
