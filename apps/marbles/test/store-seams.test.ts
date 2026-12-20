import { MemorySessionStore } from "@foundry/agents/store/memory";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { DEFAULT_POOL, type JobId, type RunId } from "@foundry/queue";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { taskId } from "@foundry/tasks";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { describe, expect, test } from "vitest";
import { Catalog } from "~/authoring/catalog";
import { taskCommandText } from "~/cli/format/tasks";
import { createEngine, type WorkspaceStoreBundle } from "~/create";
import { MemoryAutomationStore } from "~/lib/automation/store";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import { readExecutionFromStores } from "~/lib/executions";
import { MemoryExecutionStore } from "~/lib/executions/store";
import { MemoryProviderStore } from "~/lib/providers/store";
import { runStoreEffect } from "~/lib/runs/records";
import { MemoryRunStore, openRunStore } from "~/lib/runs/store";
import type { ActivityRecord, ActivityStore } from "~/lib/sandbox/activities";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import { MemoryUsageStore } from "~/lib/usage/store";

function memoryActivityStore(): ActivityStore {
  const entries = new Map<string, ActivityRecord>();
  return {
    load: () => Promise.resolve([...entries.values()]),
    put: (key, record) => {
      entries.set(key, record);
      return Promise.resolve();
    },
  };
}

describe("store seams", () => {
  test("readExecutionFromStores projects an ExecutionRun from RunStore without SQLite", async () => {
    const runStore = new MemoryRunStore();
    const queue = await openRunStore(runStore, () => undefined);
    const jobId = "jb-1" as JobId;
    const runId = "rn-1" as RunId;
    const createdAt = Date.parse("2026-06-01T10:00:00.000Z");

    await runStoreEffect(
      queue.commit({
        jobs: [
          {
            createdAt,
            handler: { name: "build" },
            id: jobId,
            input: { target: "app" },
            links: { source: "cli" },
            policy: {},
            pool: DEFAULT_POOL,
            state: {
              completedAt: createdAt + 2000,
              kind: "complete",
              output: { ok: true },
              runId,
            },
          },
        ],
        runEntries: [
          {
            body: {
              id: "obs-1",
              kind: "effect",
              startedAt: "2026-06-01T10:00:01.000Z",
              status: "complete",
              type: "write",
            },
            entryId: "obs-1",
            runId,
          },
        ],
        runs: [
          {
            attempt: 1,
            id: runId,
            jobId,
            pool: DEFAULT_POOL,
            revision: 2,
            startedAt: createdAt + 1000,
            state: {
              completedAt: createdAt + 2000,
              kind: "complete",
              output: { ok: true },
            },
          },
        ],
      })
    );

    const record = await readExecutionFromStores(runStore, runId);
    expect(record).toMatchObject({
      id: runId,
      jobId,
      kind: "workflow",
      name: "build",
      observations: [expect.objectContaining({ id: "obs-1" })],
      source: "cli",
      status: "complete",
    });
    expect(await readExecutionFromStores(runStore, "rn-missing")).toBeNull();
  });

  test("createEngine accepts an injected WorkspaceStoreBundle without touching SQLite", async () => {
    const stores: WorkspaceStoreBundle = {
      activities: memoryActivityStore(),
      artifacts: new MemoryArtifactStore(),
      authorization: new MemoryAuthorizationStore(),
      automations: new MemoryAutomationStore(),
      containers: new MemoryContainerStore(),
      executions: new MemoryExecutionStore(),
      providers: new MemoryProviderStore(),
      records: new MemoryWorkspaceRecords({ scope: "ws-bundle" }),
      runs: new MemoryRunStore(),
      sessions: new MemorySessionStore(),
      triggers: new MemoryTriggerStore(),
      usage: new MemoryUsageStore(),
      workspaces: new MemoryWorkspaceStore(),
    };
    const engine = createEngine({
      catalog: new Catalog(),
      print: () => undefined,
      root: "/tmp/marbles-store-bundle-test",
      stores,
      workspaceId: "ws-bundle",
    });
    try {
      expect(engine.sessions).toBe(stores.sessions);
      expect(engine.triggers).toBe(stores.triggers);
      expect(engine.taskStore).toBe(stores.records?.taskStore);
    } finally {
      await engine.dispose();
    }
  });

  test("taskCommandText handles pages where total is undefined", () => {
    expect(taskCommandText({ kind: "list", query: {} }, { items: [] })).toBe(
      "no tasks"
    );

    const sample = {
      createdAt: 1_780_272_000_000,
      depth: 0,
      description: null,
      id: taskId("tk-1"),
      metadata: {},
      parentId: null,
      path: "000001",
      revision: 1,
      scope: "ws",
      settledAt: null,
      status: "open" as const,
      tags: [],
      title: "Sample",
      updatedAt: 1_780_272_000_000,
    };
    expect(
      taskCommandText(
        { kind: "list", query: {} },
        { items: [sample], nextCursor: 1 }
      )
    ).toBe("tk-1  open  Sample\n1 shown");
  });
});
