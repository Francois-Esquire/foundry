import { mkdtemp, rm } from "node:fs/promises";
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
import { createClaudeCodeDriver } from "@foundry/models/providers/claude-code";
import type { ClaudeCodeSettings } from "ai-sdk-provider-claude-code";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { DatabaseActivityStore } from "~/database/activities";
import { initializeDatabase } from "~/database/open";
import type { ActivityRecord } from "~/lib/sandbox/activities";
import { HarnessActivities } from "~/lib/sandbox/activities";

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
    id: liveIdBeforeCrash,
    status: "waiting",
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
    source,
  });
  expect(
    await store.load({ includeActive: true }),
    "no longer active after finish"
  ).toHaveLength(0);
  expect(
    await store.load({ runIds: [source.runId] }),
    "still indexed by runId"
  ).toHaveLength(1);
});
