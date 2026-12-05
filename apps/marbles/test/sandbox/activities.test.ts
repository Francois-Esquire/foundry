import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type {
  HarnessActivityEvent,
  HarnessSession,
} from "@foundry/agents/harness";
import {
  createDriverSession,
  reduceHarnessActivities,
} from "@foundry/agents/harness";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Authorization } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { nodeStartedAt } from "@foundry/lib/node/process-identity";
import { createClaudeCodeDriver } from "@foundry/models/providers/claude-code";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import type { ClaudeCodeSettings } from "ai-sdk-provider-claude-code";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { DatabaseActivityStore } from "~/database/activities";
import { initializeDatabase } from "~/database/open";
import { stateDatabase } from "~/layout";
import { readRun } from "~/lib/runs/records";
import type { ActivityRecord } from "~/lib/sandbox/activities";
import { HarnessActivities } from "~/lib/sandbox/activities";
import { hostWorkspace, stageWorkspace } from "~/workspace/host";
import { liveActivities } from "~/workspace/live-work";
import { putRun } from "../helpers/queue-runs";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true }))
  );
});
const source = { definition: "review", path: ["review"], runId: "run-1" };
const event: HarnessActivityEvent = {
  actions: ["stop"],
  agentId: "reviewer",
  harness: "codex",
  id: "child-1",
  kind: "subagent",
  lifetime: "session",
  revision: 1,
  sessionId: "session-1",
  status: "running",
  title: "Review files",
};
function session(): HarnessSession {
  return {
    capabilities: { interruption: true, steering: false },
    close: vi.fn(async () => undefined),
    generate: async () => {
      throw new Error("unused");
    },
    interrupt: vi.fn(async () => undefined),
    route: { id: "test", provider: "test" },
    sessionId: "session-1",
    steer: async () => {
      throw new Error("unsupported");
    },
    stopActivity: vi.fn(async () => undefined),
    store: new MemorySessionStore(),
    stream: () => {
      throw new Error("unused");
    },
  };
}
it("persists activity, ignores stale events, and revokes live controls after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-activities-"));
  roots.push(root);
  const opened = await initializeDatabase(join(root, "marbles.db"));
  onTestFinished(() => opened.close());
  const store = () =>
    new DatabaseActivityStore({ database: opened.database, scope: "ws" });
  const host = new HarnessActivities({ store: store() });
  await host.load();
  host.attach(event.sessionId, session());
  await host.record(event, source);
  await host.record(
    { ...event, revision: 2, summary: "Checking tests" },
    source
  );
  await host.record({ ...event, revision: 1, status: "failed" }, source);
  expect(host.list()[0]?.event).toMatchObject({
    revision: 2,
    status: "running",
  });
  const restored = new HarnessActivities({ store: store() });
  await restored.load();
  expect(restored.list()[0]?.event).toMatchObject({
    actions: [],
    revision: 2,
    status: "unknown",
  });
  await expect(restored.stop(event.sessionId, event.id)).rejects.toThrow(
    "cannot be stopped"
  );
  const reopened = session();
  restored.attach(event.sessionId, reopened);
  expect(restored.list()[0]?.event).toMatchObject({
    actions: [],
    status: "unknown",
  });
  await expect(restored.stop(event.sessionId, event.id)).rejects.toThrow(
    "cannot be stopped"
  );
  await restored.record({ ...event, id: "new-process-child" }, source);
  expect(
    restored.list().find((item) => item.event.id === "new-process-child")?.event
  ).toMatchObject({ actions: ["stop"], status: "running" });
  await restored.stop(event.sessionId, "new-process-child");
  expect(reopened.stopActivity).toHaveBeenCalledWith("new-process-child");
  await restored.record(
    { ...event, actions: [], revision: 3, status: "complete" },
    source
  );
  expect(restored.list()[0]?.event.status).toBe("complete");
});
it("keeps the highest of two overlapping revisions, as its store does", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-activities-"));
  roots.push(root);
  const opened = await initializeDatabase(join(root, "marbles.db"));
  onTestFinished(() => opened.close());
  const store = new DatabaseActivityStore({
    database: opened.database,
    scope: "ws",
  });
  const host = new HarnessActivities({ store });
  await Promise.all([
    host.record({ ...event, revision: 2, status: "complete" }, source),
    host.record({ ...event, revision: 1, title: "stale" }, source),
  ]);
  expect((await store.load())[0]?.event.revision).toBe(2);
  expect(host.list()[0]?.event).toMatchObject({
    revision: 2,
    status: "complete",
  });
});

it("keeps an activity recorded while the store was still being read, when it is newer", async () => {
  const { promise: read, resolve: answer } =
    Promise.withResolvers<readonly ActivityRecord[]>();
  const host = new HarnessActivities({
    store: { load: () => read, put: () => Promise.resolve() },
  });
  const loading = host.load();
  await host.record({ ...event, revision: 2, status: "complete" }, source);
  answer([{ event: { ...event, revision: 1 }, source }]);
  await loading;
  expect(host.list()[0]?.event).toMatchObject({
    revision: 2,
    status: "complete",
  });
});

it("stops only the selected live child and rejects stale actions after close", async () => {
  const host = new HarnessActivities();
  const child = session();
  const childEvent = { ...event, sessionId: event.id };
  const tracked = host.attach(childEvent.sessionId, child, {
    delegated: true,
  });
  await host.record(childEvent, source);
  await host.stop(childEvent.sessionId, childEvent.id);
  expect(child.interrupt).toHaveBeenCalledOnce();
  expect(child.stopActivity).not.toHaveBeenCalled();
  await expect(
    host.stop(childEvent.sessionId, "another-child")
  ).rejects.toThrow();
  await tracked.close?.();
  expect(child.close).toHaveBeenCalledOnce();
  expect(host.list()[0]?.event.status).toBe("unknown");
  await expect(
    host.stop(childEvent.sessionId, childEvent.id)
  ).rejects.toThrow();
});

it("tracks a session through a wrapper and leaves the original untouched", async () => {
  const host = new HarnessActivities();
  const original = session();
  const { close, stopActivity } = original;
  const tracked = host.attach(event.sessionId, original);
  expect(tracked).not.toBe(original);
  expect(original.close).toBe(close);
  expect(original.stopActivity).toBe(stopActivity);
  expect(tracked.sessionId).toBe(original.sessionId);
  await host.record(event, source);
  await host.stop(event.sessionId, event.id);
  expect(original.stopActivity).toHaveBeenCalledWith(event.id);
  await original.close?.();
  await host.stop(event.sessionId, event.id);
  await tracked.close?.();
  await expect(host.stop(event.sessionId, event.id)).rejects.toThrow(
    "cannot be stopped"
  );
});
it("keeps identically named native children from separate sessions and runs distinct", async () => {
  const host = new HarnessActivities();
  await host.record(event, source);
  await host.record({ ...event, sessionId: "session-2" }, source);
  await host.record(event, { ...source, runId: "run-2" });
  expect(host.list()).toHaveLength(3);
});

it("redacts secrets, preserves durable sandbox activities across crash recovery without fabricating failures, and keeps recorder and Marbles revisions aligned", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-activities-e2e-"));
  roots.push(root);
  const opened = await initializeDatabase(join(root, "marbles.db"));
  onTestFinished(() => opened.close());
  const sessionStore = new MemorySessionStore();
  const makeStore = () =>
    new DatabaseActivityStore({ database: opened.database, scope: "ws" });

  const makeDriver = (
    script: (settings: ClaudeCodeSettings) => Promise<void>
  ) =>
    createClaudeCodeDriver({
      agentId: "reviewer",
      createModel: (modelId, settings) => {
        const model: LanguageModelV4 = {
          doGenerate: () => Promise.reject(new Error("unused")),
          async doStream() {
            await script(settings);
            return {
              stream: new ReadableStream({
                start(controller) {
                  controller.enqueue({
                    delta: "ok",
                    id: "t-1",
                    type: "text-delta",
                  });
                  controller.close();
                },
              }),
            };
          },
          modelId,
          provider: "claude-code",
          specificationVersion: "v4",
          supportedUrls: {},
        };
        return model;
      },
      cwd: root,
      modelId: "sonnet",
      spawnClaudeCodeProcess: () => {
        throw new Error("unused");
      },
    });

  const invokeHook = (
    settings: ClaudeCodeSettings,
    name: "PostToolUse" | "Stop",
    data: Record<string, unknown>
  ) => {
    const callback = settings.hooks?.[name]?.[0]?.hooks[0] as
      | ((payload: Record<string, unknown>) => Promise<unknown>)
      | undefined;
    if (callback === undefined) {
      throw new Error(`Hook ${name} was not registered.`);
    }
    return callback(data);
  };

  const firstHost = new HarnessActivities({
    sessions: sessionStore,
    store: makeStore(),
  });
  await firstHost.load();
  const firstDriver = makeDriver(async (settings) => {
    await invokeHook(settings, "PostToolUse", {
      tool_input: {
        command:
          'OPENAI_API_KEY=sk-live-999 curl -H "Authorization: Bearer tok-999" --token flag-secret https://api.example.com',
        description: "Dev server",
        run_in_background: true,
        timeout: 30_000,
      },
      tool_name: "Bash",
      tool_response: { backgroundTaskId: "bash-1" },
    });
    await invokeHook(settings, "PostToolUse", {
      tool_input: {
        cron: "*/5 * * * *",
        durable: true,
        prompt: "Keep checking health --password supersecret",
      },
      tool_name: "CronCreate",
      tool_response: {
        durable: true,
        humanSchedule: "Every 5 minutes",
        id: "c-live",
        nextFireAt: 1_900_000_000_000,
        recurring: true,
      },
    });
    await invokeHook(settings, "PostToolUse", {
      tool_input: {
        cron: "0 * * * *",
        durable: true,
        prompt: "Hourly check",
      },
      tool_name: "CronCreate",
      tool_response: {
        durable: true,
        humanSchedule: "Every hour",
        id: "c-unconfirmed",
        recurring: true,
      },
    });
  });
  const authorization = new Authorization({
    store: new MemoryAuthorizationStore(),
  });
  const model = {
    harness: "claude-code" as const,
    id: "sonnet",
    provider: "claude-code",
  };
  const profile = {
    allowedTools: [],
    disallowedTools: [],
    maxSteps: 4,
    mode: "scheduled" as const,
    unresolved: "deny" as const,
  };
  const firstSession = firstHost.attach(
    "session-1",
    createDriverSession(
      {
        agentId: "reviewer",
        authorization,
        model,
        onActivity: async (activity) => {
          await firstHost.record(activity, source);
        },
        profile,
        sessionId: "session-1",
        store: sessionStore,
      },
      firstDriver
    )
  );
  await firstSession.generate("turn 1");

  const stored = await makeStore().load();
  const byNative = (nativeId: string) =>
    stored.find((item) => item.event.nativeId === nativeId)?.event;
  expect(byNative("bash-1")).toMatchObject({
    deadline: expect.any(Number),
    lifetime: "session",
    startedAt: expect.any(Number),
  });
  expect(byNative("bash-1")?.command).not.toContain("sk-live-999");
  expect(byNative("bash-1")?.command).not.toContain("tok-999");
  expect(byNative("bash-1")?.command).not.toContain("flag-secret");
  expect(byNative("c-live")).toMatchObject({
    deadline: 1_900_000_000_000,
    kind: "schedule",
    lifetime: "sandbox",
    schedule: "*/5 * * * *",
    status: "waiting",
    stop: { available: false, reason: expect.any(String) },
  });
  expect(byNative("c-live")?.prompt).not.toContain("supersecret");
  const liveIdBeforeCrash = byNative("c-live")?.id;

  const crashedHost = new HarnessActivities({
    sessions: sessionStore,
    store: makeStore(),
  });
  await crashedHost.load();
  await crashedHost.record(
    {
      ...event,
      id: "crashed-session-task",
      lifetime: "session",
      nativeId: "crashed-session-task",
      revision: 1,
      status: "running",
      title: "In-flight session task",
    },
    source
  );
  const afterCrash = new HarnessActivities({
    sessions: sessionStore,
    store: makeStore(),
  });
  await afterCrash.load();
  expect(await afterCrash.closeOut(() => true)).toBe(1);

  const listedAfterCloseOut = afterCrash.list();
  const afterCloseOut = (nativeId: string) =>
    listedAfterCloseOut.find((item) => item.event.nativeId === nativeId)?.event;
  expect(afterCloseOut("crashed-session-task")).toMatchObject({
    actions: [],
    endedAt: expect.any(Number),
    status: "failed",
    stop: { available: false, reason: "Activity has already ended." },
  });
  expect(afterCloseOut("c-live")).toMatchObject({
    actions: [],
    status: "waiting",
    stop: {
      available: false,
      reason: "Activity state has not been confirmed since restart.",
    },
  });
  expect(afterCloseOut("c-unconfirmed")).toMatchObject({
    actions: [],
    status: "waiting",
    stop: {
      available: false,
      reason: "Activity state has not been confirmed since restart.",
    },
  });

  const secondDriver = makeDriver(async (settings) => {
    await invokeHook(settings, "Stop", {
      session_crons: [
        {
          id: "c-live",
          prompt: "Keep checking health --password supersecret",
          recurring: true,
          schedule: "*/5 * * * *",
        },
      ],
    });
  });
  const secondSession = afterCrash.attach(
    "session-1",
    createDriverSession(
      {
        agentId: "reviewer",
        authorization,
        model,
        onActivity: async (activity) => {
          await afterCrash.record(activity, source);
        },
        profile,
        sessionId: "session-1",
        store: sessionStore,
      },
      secondDriver
    )
  );
  await secondSession.generate("turn 2");

  const afterNextTurn = (nativeId: string) =>
    afterCrash.list().find((item) => item.event.nativeId === nativeId)?.event;
  expect(afterNextTurn("c-live")).toMatchObject({
    actions: [],
    id: liveIdBeforeCrash,
    status: "waiting",
    stop: {
      available: false,
      reason: "Claude Code does not expose a control to stop native schedules.",
    },
  });
  expect(afterNextTurn("c-unconfirmed")).toMatchObject({
    actions: [],
    status: "waiting",
    stop: {
      available: false,
      reason: "Activity state has not been confirmed since restart.",
    },
  });

  const sessionActivities = reduceHarnessActivities(
    await sessionStore.listMessages("session-1")
  );
  const storeActivities = await makeStore().load();
  for (const nativeId of ["c-live", "c-unconfirmed"]) {
    const inSession = sessionActivities.find(
      (item) => item.nativeId === nativeId
    );
    const inMarbles = storeActivities.find(
      (item) => item.event.nativeId === nativeId
    )?.event;
    expect(inMarbles?.revision, `${nativeId} revisions agree`).toBe(
      inSession?.revision
    );
    expect(inMarbles?.status, `${nativeId} status agrees`).toBe(
      inSession?.status
    );
  }

  await makeStore().put("other-terminal", {
    event: {
      ...event,
      actions: [],
      endedAt: Date.now(),
      id: "old-terminal",
      revision: 1,
      status: "complete",
      stop: { available: false, reason: "Activity has already ended." },
    },
    source: { ...source, runId: "run-old" },
  });
  const scoped = await makeStore().load({
    includeActive: true,
    runIds: ["run-1"],
  });
  expect(
    scoped.some((item) => item.event.id === "old-terminal"),
    "scoped load skips terminal activities of undisplayed runs"
  ).toBe(false);
  expect(
    scoped.some((item) => item.event.nativeId === "c-live"),
    "scoped load keeps active and displayed-run activities"
  ).toBe(true);
});

it("remembers loaded run ids and active scope instead of requerying on every refresh", async () => {
  const queries: Array<{
    readonly includeActive?: boolean;
    readonly runIds?: readonly string[];
  }> = [];
  const storeRecords: ActivityRecord[] = [
    { event, source: { ...source, runId: "run-1" } },
    {
      event: { ...event, id: "child-2", status: "complete" },
      source: { ...source, runId: "run-2" },
    },
  ];
  const host = new HarnessActivities({
    store: {
      load: async (query) => {
        queries.push(query ?? {});
        const runIds = new Set(query?.runIds ?? []);
        return storeRecords.filter(
          (item) =>
            runIds.has(item.source.runId) ||
            (query?.includeActive === true &&
              (item.event.status === "running" ||
                item.event.status === "waiting"))
        );
      },
      put: () => Promise.resolve(),
    },
  });

  await host.load({ includeActive: true, runIds: ["run-1"] });
  await host.load({ includeActive: true, runIds: ["run-1"] });
  await host.load({ includeActive: true, runIds: ["run-1", "run-2"] });
  await host.load({ runIds: ["run-1", "run-2"] });

  expect(queries, "queries only unseen runs and loads active once").toEqual([
    { includeActive: true, runIds: ["run-1"] },
    { runIds: ["run-2"] },
  ]);
  expect(host.list(), "both runs loaded").toHaveLength(2);
});

it("updates indexed status and runId columns when higher revisions settle an activity", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-activities-index-"));
  roots.push(root);
  const opened = await initializeDatabase(join(root, "marbles.db"));
  onTestFinished(() => opened.close());
  const store = new DatabaseActivityStore({
    database: opened.database,
    scope: "ws",
  });

  await store.put("k-1", { event, source });
  expect(
    await store.load({ includeActive: true }),
    "active before finish"
  ).toHaveLength(1);

  await store.put("k-1", {
    event: {
      ...event,
      actions: [],
      endedAt: Date.now(),
      revision: 2,
      status: "complete",
      stop: { available: false, reason: "Activity has already ended." },
    },
    source: { ...source, runId: "run-2" },
  });
  expect(
    await store.load({ includeActive: true }),
    "no longer active after finish"
  ).toHaveLength(0);
  expect(
    await store.load({ runIds: [source.runId] }),
    "old runId index entry replaced on higher revision"
  ).toHaveLength(0);
  expect(
    await store.load({ runIds: ["run-2"] }),
    "updated runId indexed on higher revision"
  ).toHaveLength(1);
});

it("reopens a Claude task after restart when an unordered terminal notification precedes a newer ordered task_started", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-claude-restart-"));
  roots.push(root);
  const sessionStore = new MemorySessionStore();
  const authorization = new Authorization({
    store: new MemoryAuthorizationStore(),
  });
  const model = {
    harness: "claude-code" as const,
    id: "sonnet",
    provider: "claude-code",
  };
  const profile = {
    allowedTools: [],
    disallowedTools: [],
    maxSteps: 4,
    mode: "scheduled" as const,
    unresolved: "deny" as const,
  };
  const makeDriver = (
    script: (settings: ClaudeCodeSettings) => Promise<void>
  ) =>
    createClaudeCodeDriver({
      agentId: "reviewer",
      createModel: (modelId, settings) => {
        const fakeModel: LanguageModelV4 = {
          doGenerate: () => Promise.reject(new Error("unused")),
          async doStream() {
            await script(settings);
            return {
              stream: new ReadableStream({
                start(controller) {
                  controller.enqueue({
                    delta: "ok",
                    id: "t-1",
                    type: "text-delta",
                  });
                  controller.close();
                },
              }),
            };
          },
          modelId,
          provider: "claude-code",
          specificationVersion: "v4",
          supportedUrls: {},
        };
        return fakeModel;
      },
      cwd: root,
      modelId: "sonnet",
      spawnClaudeCodeProcess: () => {
        throw new Error("unused");
      },
    });
  const uuid = "00000000-0000-4000-8000-000000000001" as const;

  const firstSession = createDriverSession(
    {
      agentId: "reviewer",
      authorization,
      model,
      profile,
      sessionId: "session-restart",
      store: sessionStore,
    },
    makeDriver(async (settings) => {
      await settings.onSdkMessage?.({
        description: "Initial run",
        is_backgrounded: true,
        run_id: "run-001",
        session_id: "sdk-1",
        subtype: "task_started",
        task_id: "task-restart",
        task_type: "local_agent",
        type: "system",
        uuid,
      });
    })
  );
  await firstSession.generate("turn 1");

  const observedAfterRestart: HarnessActivityEvent[] = [];
  const secondSession = createDriverSession(
    {
      agentId: "reviewer",
      authorization,
      model,
      onActivity: (activity) => {
        observedAfterRestart.push(activity);
      },
      profile,
      sessionId: "session-restart",
      store: sessionStore,
    },
    makeDriver(async (settings) => {
      await settings.onSdkMessage?.({
        output_file: "/tmp/task-restart",
        session_id: "sdk-1",
        status: "completed",
        subtype: "task_notification",
        summary: "Run 1 done",
        task_id: "task-restart",
        type: "system",
        uuid,
      });
      await settings.onSdkMessage?.({
        description: "Resumed run 2",
        is_backgrounded: true,
        run_id: "run-002",
        session_id: "sdk-1",
        subtype: "task_started",
        task_id: "task-restart",
        task_type: "local_agent",
        type: "system",
        uuid,
      });
    })
  );
  await secondSession.generate("turn 2");

  expect(
    observedAfterRestart.map((item) => ({
      endedAt: item.endedAt !== undefined,
      status: item.status,
      title: item.title,
    })),
    "restarted driver forwards run-002 and recorder reopens using persisted run-001"
  ).toEqual([
    { endedAt: true, status: "complete", title: "Native task" },
    { endedAt: false, status: "running", title: "Resumed run 2" },
    { endedAt: false, status: "unknown", title: "Resumed run 2" },
  ]);
});

it("filters liveWork activities to live runs and keeps retiring-generation completions after the retiring generation exits", async () => {
  const root = await mkdtemp(join(tmpdir(), "marbles-retiring-activities-"));
  roots.push(root);
  const state = join(root, "state");
  const workspaceDir = join(root, "workspace");
  await mkdir(workspaceDir, { recursive: true });
  const sourceFile = join(workspaceDir, "marbles.ts");
  await writeFile(
    sourceFile,
    `import { step } from "@foundry.sh/marbles";
export const plain = step("plain").do(() => 1);
`
  );

  // 1. liveActivities excludes completed/non-live runs from liveWork IPC payloads.
  const liveRunActivity: ActivityRecord = {
    event: { ...event, id: "live-act" },
    source: { ...source, runId: "run-live" },
  };
  const historicalActivity: ActivityRecord = {
    event: { ...event, id: "old-act", status: "complete" },
    source: { ...source, runId: "run-old" },
  };
  expect(
    liveActivities(
      [liveRunActivity, historicalActivity],
      [{ record: { id: "run-live" } as never, work: [] }]
    ),
    "liveWork only includes activities of live runs"
  ).toEqual([liveRunActivity]);
  expect(
    liveActivities([liveRunActivity, historicalActivity], []),
    "no live runs produces no liveWork activities"
  ).toEqual([]);

  // 1b. liveActivities bounds large histories for a single live run under the IPC line budget, keeping active and newest records first.
  const heavyCommand = "x".repeat(1800);
  const heavyPrompt = "y".repeat(1800);
  const bigLiveHistory: ActivityRecord[] = [
    ...Array.from({ length: 350 }, (_, index) => ({
      event: {
        ...event,
        actions: [] as const,
        command: heavyCommand,
        endedAt: 1_700_000_000_000 + index,
        id: `completed-${String(index)}`,
        prompt: heavyPrompt,
        revision: 2,
        status: "complete" as const,
        stop: {
          available: false as const,
          reason: "Activity has already ended.",
        },
      },
      source: { ...source, runId: "run-live" },
    })),
    {
      event: {
        ...event,
        actions: ["stop"] as const,
        command: heavyCommand,
        id: "still-running",
        prompt: heavyPrompt,
        revision: 1,
        startedAt: 1_699_999_000_000,
        status: "running" as const,
        stop: { available: true as const },
      },
      source: { ...source, runId: "run-live" },
    },
  ];
  const unboundedBytes = Buffer.byteLength(JSON.stringify(bigLiveHistory));
  expect(unboundedBytes, "fixture exceeds 1 MiB unbounded").toBeGreaterThan(
    1024 * 1024
  );
  const bounded = liveActivities(
    bigLiveHistory,
    [{ record: { id: "run-live" } as never, work: [] }],
    64 * 1024
  );
  expect(
    Buffer.byteLength(JSON.stringify(bounded)),
    "bounded payload stays within byte budget"
  ).toBeLessThanOrEqual(64 * 1024);
  expect(
    bounded.some((item) => item.event.id === "still-running"),
    "active stoppable activity prioritized over older completed history"
  ).toBe(true);
  expect(
    bounded.some((item) => item.event.id === "completed-349"),
    "newest completed activity retained within budget"
  ).toBe(true);
  expect(
    bounded.some((item) => item.event.id === "completed-0"),
    "oldest completed activities trimmed when exceeding budget"
  ).toBe(false);

  // 1c. Combined activities from multiple retiring generations also stay within one snapshot IPC budget.
  const secondGenHistory: ActivityRecord[] = [
    ...Array.from({ length: 200 }, (_, index) => ({
      event: {
        ...event,
        actions: [] as const,
        command: heavyCommand,
        endedAt: 1_700_000_000_000 + index,
        id: `gen2-completed-${String(index)}`,
        prompt: heavyPrompt,
        revision: 2,
        status: "complete" as const,
        stop: {
          available: false as const,
          reason: "Activity has already ended.",
        },
      },
      source: { ...source, runId: "run-live-2" },
    })),
    {
      event: {
        ...event,
        actions: ["stop"] as const,
        command: heavyCommand,
        id: "gen2-running",
        prompt: heavyPrompt,
        revision: 1,
        startedAt: 1_699_999_000_000,
        status: "running" as const,
        stop: { available: true as const },
      },
      source: { ...source, runId: "run-live-2" },
    },
  ];
  const combinedBounded = liveActivities(
    [...bigLiveHistory, ...secondGenHistory],
    [
      { record: { id: "run-live" } as never, work: [] },
      { record: { id: "run-live-2" } as never, work: [] },
    ],
    128 * 1024
  );
  expect(
    Buffer.byteLength(JSON.stringify(combinedBounded)),
    "combined multi-generation payload stays within IPC budget"
  ).toBeLessThanOrEqual(128 * 1024);
  expect(
    combinedBounded.some((item) => item.event.id === "still-running") &&
      combinedBounded.some((item) => item.event.id === "gen2-running"),
    "active activities from both retiring generations are preserved"
  ).toBe(true);

  // 2. Retiring generation rev 2 completion must not revert to rev 1 unknown after retiring gen exits.
  const host = await hostWorkspace({
    artifacts: join(root, "artifacts"),
    source: sourceFile,
    state,
  });
  onTestFinished(() => host.close());

  const opened = await initializeDatabase(stateDatabase(state));
  onTestFinished(() => opened.close());
  const queueStore = makeSqliteQueueStore({
    database: opened.database,
    scope: host.id,
  });
  const activityStore = new DatabaseActivityStore({
    database: opened.database,
    scope: host.id,
  });
  const retiringRunId = "rn-retiring-1";
  const retiringSource = {
    definition: "plain",
    path: ["plain"],
    runId: retiringRunId,
  };
  const rev1Running: ActivityRecord = {
    event: {
      ...event,
      id: "retiring-act",
      revision: 1,
      status: "running",
      title: "Retiring task",
    },
    source: retiringSource,
  };
  const rev2Complete: ActivityRecord = {
    event: {
      ...rev1Running.event,
      actions: [],
      endedAt: 1_700_000_050_000,
      revision: 2,
      status: "complete",
      stop: { available: false, reason: "Activity has already ended." },
    },
    source: retiringSource,
  };

  const handoffRunId = "rn-handoff-1";
  const handoffSource = {
    definition: "plain",
    path: ["plain"],
    runId: handoffRunId,
  };
  const handoffRev1: ActivityRecord = {
    event: {
      ...event,
      id: "handoff-act",
      revision: 1,
      status: "running",
      title: "Handoff task",
    },
    source: handoffSource,
  };
  const handoffRev2: ActivityRecord = {
    event: {
      ...handoffRev1.event,
      actions: [],
      endedAt: 1_700_000_060_000,
      revision: 2,
      status: "complete",
      stop: { available: false, reason: "Activity has already ended." },
    },
    source: handoffSource,
  };

  await putRun(queueStore, retiringRunId, "running", {
    at: 1_700_000_000_000,
    owner: {
      pid: process.ppid,
      started: nodeStartedAt(process.ppid) ?? null,
    },
    step: "plain",
  });
  await activityStore.put("retiring-key", rev1Running);
  await putRun(queueStore, handoffRunId, "running", {
    at: 1_700_000_000_000,
    owner: {
      pid: process.ppid,
      started: nodeStartedAt(process.ppid) ?? null,
    },
    step: "plain",
  });
  await activityStore.put("handoff-key", handoffRev1);

  // Start a fresh host while the retiring runs are still live (loads rev 1 active at startup).
  await host.close();
  const nextHost = await (
    await stageWorkspace({
      artifacts: join(root, "artifacts"),
      source: sourceFile,
      state,
    })
  ).start();
  onTestFinished(() => nextHost.close());
  expect(
    nextHost.engine.activities
      .list()
      .find((item) => item.event.id === "retiring-act")?.event,
    "startup caches rev 1 as unknown locally while owned by retiring generation"
  ).toMatchObject({ revision: 1, status: "unknown" });

  // Retiring generation finishes both activities (persists rev 2) while still reporting liveWork.
  await activityStore.put("retiring-key", rev2Complete);
  await activityStore.put("handoff-key", handoffRev2);
  const runRecord = await readRun(queueStore, retiringRunId);
  const handoffRecord = await readRun(queueStore, handoffRunId);
  if (runRecord === null || handoffRecord === null) {
    throw new Error("Expected seeded retiring run records.");
  }
  const whileRetiring = await nextHost.snapshot(
    [
      { record: runRecord, work: [] },
      { record: handoffRecord, work: [] },
    ],
    [rev2Complete, handoffRev2]
  );
  expect(
    whileRetiring.runs
      .find((item) => item.id === retiringRunId)
      ?.activities?.find((item) => item.id === "retiring-act"),
    "while retiring gen is alive, dashboard shows rev 2 complete"
  ).toMatchObject({ revision: 2, status: "complete" });

  // Retiring generation settles retiringRunId and suspends/hands off handoffRunId into local scopes before exiting.
  await putRun(queueStore, retiringRunId, "complete", {
    at: 1_700_000_050_000,
    step: "plain",
  });
  await putRun(queueStore, handoffRunId, "suspended", {
    at: 1_700_000_060_000,
    step: "plain",
  });
  const hasScope = vi
    .spyOn(nextHost.engine.scopes, "has")
    .mockImplementation((id) => id === handoffRunId);
  const afterRetiringExits = await nextHost.snapshot([], []);
  hasScope.mockRestore();
  expect(
    afterRetiringExits.runs
      .find((item) => item.id === retiringRunId)
      ?.activities?.find((item) => item.id === "retiring-act"),
    "after retiring gen exits, dashboard keeps rev 2 complete instead of reverting to rev 1 unknown"
  ).toMatchObject({ revision: 2, status: "complete" });
  expect(
    afterRetiringExits.runs
      .find((item) => item.id === handoffRunId)
      ?.activities?.find((item) => item.id === "handoff-act"),
    "exiting elsewhere refreshes persisted rev 2 even when the run already has a local scope"
  ).toMatchObject({ revision: 2, status: "complete" });
});
