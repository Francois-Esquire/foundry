import { Sessions } from "@foundry/agents/session";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { Events, type Observation, observe, subscribe } from "@foundry/events";
import { SqliteEventStore } from "@foundry/events/store/sqlite";
import { createQueueClient } from "@foundry/queue/client";
import { SqliteQueueStore } from "@foundry/queue/store/sqlite";
import { createContainers } from "@foundry/sandbox/node";
import { SqliteContainerStore } from "@foundry/sandbox/store/sqlite";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { ScheduleDispatch } from "@foundry/scheduling";
import { createSchedulerClient } from "@foundry/scheduling/client";
import { queueDispatchOver } from "@foundry/scheduling/queue";
import { SqliteScheduleStore } from "@foundry/scheduling/store/sqlite";
import {
  WorkspaceCatalog,
  type WorkspaceId,
  Workspaces,
} from "@foundry/workspaces";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { SqliteWorkspaceStore } from "@foundry/workspaces/store/sqlite";
import { Effect, Layer } from "effect";
import { describe, expect, it, vi } from "vitest";
import { testMachine } from "./helpers/records";

describe.each(["memory", "sqlite"] as const)(
  "%s producer bindings",
  (backend) => {
    async function open() {
      if (backend === "memory") {
        return;
      }
      const machine = await testMachine();
      const { database } = machine.database;
      const scope = "independent";
      const events = new Events({
        store: new SqliteEventStore({ database, scope }),
      });
      return {
        close: () => machine.close(),
        options: { database, events, scope },
      };
    }

    it("delivers compact queue and schedule facts while preserving their native streams", async () => {
      const db = await open();
      const queue = createQueueClient(
        db ? { store: SqliteQueueStore(db.options) } : {}
      );
      const scheduler = createSchedulerClient({
        dispatch: Layer.succeed(
          ScheduleDispatch,
          queueDispatchOver({
            cancel: (id, reason) =>
              Effect.promise(() => queue.cancel(id, reason)),
            getJob: (id) => Effect.promise(() => queue.getJob(id)),
            submit: (input) => Effect.promise(() => queue.submit(input)),
          })
        ),
        ...(db ? { store: SqliteScheduleStore(db.options) } : {}),
      });
      const native: string[] = [];
      const offQueue = queue.subscribe(({ type }) => {
        native.push(type);
      });
      const offSchedule = scheduler.subscribe(({ type }) => {
        native.push(type);
      });
      const jobs: unknown[] = [];
      const schedules: unknown[] = [];
      const handles: Observation[] = [];
      const off = subscribe(
        queue,
        (event) => {
          jobs.push(event.data);
        },
        { types: ["job.submitted"] }
      );
      try {
        handles.push(
          await observe(
            queue,
            (event) => {
              jobs.push(event.data);
            },
            { name: "jobs", types: ["job.submitted"] }
          )
        );
        handles.push(
          await observe(
            scheduler,
            (event) => {
              schedules.push(event.data);
            },
            { name: "schedules", types: ["schedule.registered"] }
          )
        );
        const target = { handler: { name: "sync" }, input: { secret: "omit" } };
        await scheduler.register({
          cadence: { everyMs: 60_000, kind: "interval" },
          id: "sync",
          state: "paused",
          target,
        });
        await queue.register("sync", () => ({
          kind: "complete",
          output: null,
        }));
        const job = await queue.submit(target);
        await vi.waitFor(() => {
          expect(native).toEqual(
            expect.arrayContaining(["schedule.registered", "job.submitted"])
          );
          expect(jobs).toEqual([{ jobId: job.id }, { jobId: job.id }]);
          expect(schedules).toEqual([{ scheduleId: "sync" }]);
        });
      } finally {
        off();
        offQueue();
        offSchedule();
        await Promise.all(handles.map((handle) => handle.remove()));
        await scheduler.dispose();
        await queue.dispose();
        db?.close();
      }
    });

    it("observes session, sandbox and workspace commits without starting a Marbles engine", async () => {
      const db = await open();
      const sessions = new Sessions(
        db ? { store: new SqliteSessionStore(db.options) } : {}
      );
      const containers = createContainers({
        driver: createFakeDriver() as never,
        instanceLabel: "bindings",
        ...(db ? { store: new SqliteContainerStore(db.options) } : {}),
      });
      const store = db
        ? new SqliteWorkspaceStore(db.options)
        : new MemoryWorkspaceStore();
      const workspaces = new Workspaces({ store });
      const changes: string[] = [];
      const record = ({ type }: { type: string }) => {
        changes.push(type);
      };
      const handles: Observation[] = [];
      try {
        handles.push(await observe(sessions, record, { name: "sessions" }));
        handles.push(
          await observe(containers, record, {
            name: "containers",
            types: ["sandbox.created"],
          })
        );
        handles.push(
          await observe(workspaces, record, {
            name: "workspaces",
            types: ["workspace.created"],
          })
        );
        await sessions.createSession({ id: "s1" });
        const sandbox = await containers.start({
          image: "docker.io/oven/bun:1",
        });
        await sandbox.close();
        const now = Date.now();
        await new WorkspaceCatalog(store, () => undefined).create({
          entries: [],
          workspace: {
            createdAt: now,
            id: crypto.randomUUID() as WorkspaceId,
            lastReconciledAt: now,
            name: "alpha",
            revision: 1,
            source: { kind: "host", path: "/src/alpha", sourceId: null },
            updatedAt: now,
          },
        });
        await vi.waitFor(() =>
          expect(changes.toSorted()).toEqual([
            "sandbox.created",
            "session.created",
            "workspace.created",
          ])
        );
      } finally {
        await Promise.all(handles.map((handle) => handle.remove()));
        await containers.shutdown();
        await workspaces.closeAll();
        db?.close();
      }
    });
  }
);
